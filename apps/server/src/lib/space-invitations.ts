import type { Transaction } from 'kysely';

import {
  AccountStatus,
  hasWorkspaceRole,
  type SpaceAttributes,
  spaceAttributesSchema,
  UserStatus,
  WorkspaceStatus,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema, SelectNode } from '@colanode/server/data/schema';
import { allowsWorkspaceInvitations } from '@colanode/server/lib/creation-policy';
import { strongestRole } from '@colanode/server/lib/groups';
import {
  addRegisteredGuest,
  announceAddedGuest,
  createGuestInvitation,
  findInviteeMembership,
  hashInvitationToken,
  joinWorkspaceAsGuest,
  publishGuestJoined,
} from '@colanode/server/lib/guest-invitations';
import {
  fetchNodeUpdates,
  persistNodeUpdate,
  publishNodeUpdate,
} from '@colanode/server/lib/nodes';

type InvitationRole = 'viewer' | 'editor';

const lockManagedSpace = async (
  trx: Transaction<DatabaseSchema>,
  spaceId: string,
  workspaceId: string,
  inviterId: string
) => {
  const space = await trx
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', spaceId)
    .where('workspace_id', '=', workspaceId)
    .where('type', '=', 'space')
    .where('parent_id', 'is', null)
    .forUpdate()
    .executeTakeFirst();
  if (
    !space ||
    space.root_id !== spaceId ||
    space.attributes.type !== 'space' ||
    space.attributes.collaborators[inviterId] !== 'admin'
  ) {
    return null;
  }

  const inviter = await trx
    .selectFrom('users')
    .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .select(['users.role', 'users.account_id', 'workspaces.kind'])
    .where('users.id', '=', inviterId)
    .where('workspaces.id', '=', workspaceId)
    .where('users.status', '=', UserStatus.Active)
    .where('workspaces.status', '=', WorkspaceStatus.Active)
    .where('accounts.status', '=', AccountStatus.Active)
    .forShare()
    .executeTakeFirst();
  return inviter && hasWorkspaceRole(inviter.role, 'admin')
    ? { space, inviter }
    : null;
};

const grantSpaceAccess = async (
  trx: Transaction<DatabaseSchema>,
  space: SelectNode,
  inviterId: string,
  memberId: string,
  role: InvitationRole
) => {
  const updates = await fetchNodeUpdates(space.id, trx);
  const ydoc = new YDoc(updates.map(({ data }) => data));
  const attributes = ydoc.getObject<SpaceAttributes>();
  // An invitation can add access without lowering an existing direct role.
  const currentRole = attributes.collaborators[memberId];
  const nextRole = strongestRole(currentRole, role)!;
  if (currentRole === nextRole) return null;
  const update = ydoc.update(spaceAttributesSchema, {
    ...attributes,
    collaborators: { ...attributes.collaborators, [memberId]: nextRole },
  });
  if (!update) throw new Error('Could not save Space access');
  return persistNodeUpdate(
    trx,
    space,
    inviterId,
    ydoc.getObject<SpaceAttributes>(),
    update
  );
};

type ManageSpaceInvitations = {
  workspaceId: string;
  spaceId: string;
  inviterId: string;
};

export const listSpaceInvitations = (input: ManageSpaceInvitations) =>
  database.transaction().execute(async (trx) => {
    if (
      !(await lockManagedSpace(
        trx,
        input.spaceId,
        input.workspaceId,
        input.inviterId
      ))
    )
      return null;
    const rows = await trx
      .selectFrom('space_invitations')
      .select(['email', 'role', 'expires_at'])
      .where('space_id', '=', input.spaceId)
      .where('expires_at', '>', new Date())
      .orderBy('email')
      .execute();
    return rows.map(({ email, role, expires_at }) => ({
      email,
      role,
      expiresAt: expires_at.toISOString(),
    }));
  });

export const cancelSpaceInvitation = (
  input: ManageSpaceInvitations & { email: string }
) =>
  database.transaction().execute(async (trx) => {
    if (
      !(await lockManagedSpace(
        trx,
        input.spaceId,
        input.workspaceId,
        input.inviterId
      ))
    )
      return false;
    await trx
      .deleteFrom('space_invitations')
      .where('space_id', '=', input.spaceId)
      .where('email', '=', input.email.trim().toLowerCase())
      .execute();
    return true;
  });

export const inviteToSpace = async (
  input: ManageSpaceInvitations & {
    email: string;
    role: InvitationRole;
    /** Adds someone registered at once, or refuses. Never makes a link. */
    direct?: boolean;
  }
) => {
  const result = await database.transaction().execute(async (trx) => {
    const target = await lockManagedSpace(
      trx,
      input.spaceId,
      input.workspaceId,
      input.inviterId
    );
    if (!target) return null;

    const email = input.email.trim().toLowerCase();
    const member = await findInviteeMembership(trx, input.workspaceId, email);
    if (
      member &&
      (member.status !== UserStatus.Active ||
        member.role === 'none' ||
        member.account_status === AccountStatus.Suspended)
    )
      return null;

    const added =
      input.direct && !member
        ? await addRegisteredGuest(trx, { ...input, email })
        : null;
    const memberId =
      member?.account_status === AccountStatus.Active
        ? member.id
        : added?.userId;
    if (memberId) {
      const update = await grantSpaceAccess(
        trx,
        target.space,
        input.inviterId,
        memberId,
        input.role
      );
      await trx
        .deleteFrom('space_invitations')
        .where('space_id', '=', input.spaceId)
        .where('email', '=', email)
        .execute();
      return { type: 'shared' as const, update, added };
    }

    if (input.direct || !allowsWorkspaceInvitations(target.inviter.kind))
      return null;
    const { token, invitation } = createGuestInvitation(
      input.inviterId,
      input.role
    );
    await trx
      .insertInto('space_invitations')
      .values({ space_id: input.spaceId, email, ...invitation })
      .onConflict((conflict) =>
        conflict.columns(['space_id', 'email']).doUpdateSet(invitation)
      )
      .execute();
    return { type: 'invited' as const, token };
  });
  if (result?.type === 'shared') {
    if (result.added) await announceAddedGuest(input.workspaceId, result.added);
    if (result.update) publishNodeUpdate(result.update);
    return { type: result.type };
  }
  return result;
};

export const acceptSpaceInvitation = async (
  accountId: string,
  token: string
) => {
  const result = await database.transaction().execute(async (trx) => {
    const account = await trx
      .selectFrom('accounts')
      .select(['id', 'email', 'name', 'avatar'])
      .where('id', '=', accountId)
      .where('status', '=', AccountStatus.Active)
      .executeTakeFirst();
    if (!account) return null;

    const tokenHash = hashInvitationToken(token);
    const pending = await trx
      .selectFrom('space_invitations as invite')
      .innerJoin('nodes as space', 'space.id', 'invite.space_id')
      .select(['invite.space_id', 'invite.inviter_id', 'space.workspace_id'])
      .where('invite.token_hash', '=', tokenHash)
      .where('invite.email', '=', account.email.toLowerCase())
      .where('invite.expires_at', '>', new Date())
      .executeTakeFirst();
    if (!pending) return null;

    // All Space invitation mutations lock the Space before changing the token.
    const target = await lockManagedSpace(
      trx,
      pending.space_id,
      pending.workspace_id,
      pending.inviter_id
    );
    if (!target) return null;

    const invitation = await trx
      .selectFrom('space_invitations')
      .select('role')
      .where('space_id', '=', pending.space_id)
      .where('token_hash', '=', tokenHash)
      .where('email', '=', account.email.toLowerCase())
      .where('expires_at', '>', new Date())
      .forUpdate()
      .executeTakeFirst();
    if (!invitation) return null;

    const member = await joinWorkspaceAsGuest(
      trx,
      { id: pending.workspace_id, kind: target.inviter.kind },
      account,
      target.inviter.account_id
    );
    if (!member) return null;

    const update = await grantSpaceAccess(
      trx,
      target.space,
      pending.inviter_id,
      member.userId,
      invitation.role
    );
    await trx
      .deleteFrom('space_invitations')
      .where('token_hash', '=', tokenHash)
      .execute();
    return {
      workspaceId: pending.workspace_id,
      spaceId: pending.space_id,
      ...member,
      update,
    };
  });

  if (!result) return null;
  publishGuestJoined(accountId, result);
  if (result.update) publishNodeUpdate(result.update);
  return {
    workspaceId: result.workspaceId,
    spaceId: result.spaceId,
    userId: result.userId,
  };
};
