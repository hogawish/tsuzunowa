import { createHash, randomBytes } from 'node:crypto';

import type { Transaction } from 'kysely';

import {
  AccountStatus,
  generateId,
  IdType,
  UserStatus,
  type WorkspaceKind,
  WorkspaceStatus,
} from '@colanode/core';
import type {
  DatabaseSchema,
  SelectAccount,
} from '@colanode/server/data/schema';
import {
  allowsWorkspaceInvitations,
  canReachServerAccounts,
} from '@colanode/server/lib/creation-policy';
import { eventBus } from '@colanode/server/lib/event-bus';
import { jobService } from '@colanode/server/services/job-service';

export const hashInvitationToken = (token: string) =>
  createHash('sha256').update(token).digest('hex');

export const createGuestInvitation = (
  inviterId: string,
  role: 'viewer' | 'editor'
) => {
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    invitation: {
      role,
      token_hash: hashInvitationToken(token),
      inviter_id: inviterId,
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
  };
};

export const findInviteeMembership = (
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  email: string
) =>
  trx
    .selectFrom('users')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .select([
      'users.id',
      'users.status',
      'users.role',
      'accounts.status as account_status',
    ])
    .where('users.workspace_id', '=', workspaceId)
    .where('accounts.email', '=', email)
    .forShare(['users', 'accounts'])
    .executeTakeFirst();

export const joinWorkspaceAsGuest = async (
  trx: Transaction<DatabaseSchema>,
  workspace: { id: string; kind: WorkspaceKind | null },
  account: Pick<SelectAccount, 'id' | 'email' | 'name' | 'avatar'>,
  inviterAccountId: string
) => {
  const readMember = () =>
    trx
      .selectFrom('users')
      .select(['id', 'status', 'role'])
      .where('workspace_id', '=', workspace.id)
      .where('account_id', '=', account.id)
      .forUpdate()
      .executeTakeFirst();

  let member = await readMember();
  let joined = false;
  if (!member) {
    if (!allowsWorkspaceInvitations(workspace.kind)) return null;
    member = await trx
      .insertInto('users')
      .values({
        id: generateId(IdType.User),
        account_id: account.id,
        workspace_id: workspace.id,
        email: account.email,
        name: account.name,
        avatar: account.avatar,
        role: 'guest',
        created_by: inviterAccountId,
        created_at: new Date(),
        status: UserStatus.Active,
        max_file_size: '0',
        storage_limit: '0',
      })
      .onConflict((conflict) =>
        conflict.columns(['workspace_id', 'account_id']).doNothing()
      )
      .returning(['id', 'status', 'role'])
      .executeTakeFirst();
    joined = Boolean(member);
    member ??= await readMember();
  }

  if (!member || member.status !== UserStatus.Active || member.role === 'none')
    return null;
  return { userId: member.id, joined };
};

/**
 * Adds a registered person as a guest without an invitation link. The same
 * people may do this who can find accounts outside the Workspace. The check
 * is repeated here because a request need not come from the search.
 */
export const addRegisteredGuest = async (
  trx: Transaction<DatabaseSchema>,
  input: { workspaceId: string; inviterId: string; email: string }
) => {
  const inviter = await trx
    .selectFrom('users')
    .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .select(['users.role', 'users.account_id', 'workspaces.kind'])
    .where('accounts.status', '=', AccountStatus.Active)
    .where('users.id', '=', input.inviterId)
    .where('users.status', '=', UserStatus.Active)
    .where('workspaces.id', '=', input.workspaceId)
    .where('workspaces.status', '=', WorkspaceStatus.Active)
    .forShare()
    .executeTakeFirst();
  if (!inviter || !canReachServerAccounts(inviter.kind, inviter.role))
    return null;

  const account = await trx
    .selectFrom('accounts')
    .select(['id', 'email', 'name', 'avatar'])
    .where('email', '=', input.email)
    .where('status', '=', AccountStatus.Active)
    .forShare()
    .executeTakeFirst();
  if (!account) return null;

  const member = await joinWorkspaceAsGuest(
    trx,
    { id: input.workspaceId, kind: inviter.kind },
    account,
    inviter.account_id
  );
  return member && { ...member, accountId: account.id };
};

export type AddedGuest = NonNullable<
  Awaited<ReturnType<typeof addRegisteredGuest>>
>;

/** Call after the transaction. Tells the person's devices, and emails them. */
export const announceAddedGuest = async (
  workspaceId: string,
  { accountId, ...member }: AddedGuest
) => {
  publishGuestJoined(accountId, { workspaceId, ...member });
  if (member.joined)
    await jobService.addJob({
      type: 'email.workspace.invitation.send',
      userId: member.userId,
    });
};

export const publishGuestJoined = (
  accountId: string,
  result: { workspaceId: string; userId: string; joined: boolean }
) => {
  if (result.joined) {
    eventBus.publish({
      type: 'user.created',
      accountId,
      userId: result.userId,
      workspaceId: result.workspaceId,
    });
  }
};
