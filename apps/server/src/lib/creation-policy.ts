import type { Kysely, Transaction } from 'kysely';

import {
  AccountStatus,
  hasWorkspaceRole,
  UserStatus,
  type WorkspaceKind,
  type WorkspaceRole,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import type { WorkspaceContext } from '@colanode/server/types/api';

export const canManageWorkspaceCreation = async (accountId: string) => {
  if (
    config.workspace.creation !== 'managed' ||
    !config.administration.operatorAccountIds.includes(accountId)
  ) {
    return false;
  }
  const account = await database
    .selectFrom('accounts')
    .select('id')
    .where('id', '=', accountId)
    .where('status', '=', AccountStatus.Active)
    .executeTakeFirst();
  return !!account;
};

export const readWorkspaceCreationGrant = async (
  accountId: string,
  db: Kysely<DatabaseSchema> = database
) => {
  const change = await db
    .selectFrom('workspace_creation_audit')
    .select(['allowed', 'changed_by as changedBy', 'changed_at as changedAt'])
    .where('target_account_id', '=', accountId)
    .orderBy('sequence', 'desc')
    .limit(1)
    .executeTakeFirst();
  return change ?? { allowed: false, changedBy: null, changedAt: null };
};

export const canCreateWorkspace = async (
  accountId: string,
  db: Kysely<DatabaseSchema> = database
): Promise<boolean> => {
  const { creation, allowedCreatorAccountIds } = config.workspace;
  switch (creation) {
    case 'all':
      return true;
    case 'allowlist':
      return allowedCreatorAccountIds.includes(accountId);
    case 'managed':
      return (await readWorkspaceCreationGrant(accountId, db)).allowed;
  }
};

export const readPersonalWorkspaceAllowance = async (
  accountId: string,
  db: Kysely<DatabaseSchema> = database
) => {
  const limit = config.workspace.personal?.maxPerAccount;
  if (limit === undefined) return undefined;
  const result = await db
    .selectFrom('workspaces')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('created_by', '=', accountId)
    .where('kind', '=', 'personal')
    .executeTakeFirstOrThrow();
  return { used: Number(result.count), limit };
};

export const allowsWorkspaceInvitations = (kind?: WorkspaceKind | null) =>
  kind !== 'personal' || config.workspace.personal?.invitations !== false;

/**
 * Whether a Workspace member may look up accounts outside the Workspace and
 * add them as guests. A server that lets everyone create a team Workspace
 * would otherwise open its accounts to anyone who creates one.
 */
export const canReachServerAccounts = (
  kind: WorkspaceKind | null | undefined,
  role: WorkspaceRole
) =>
  kind === 'team' &&
  hasWorkspaceRole(role, 'admin') &&
  allowsWorkspaceInvitations(kind) &&
  config.workspace.creation !== 'all';

export const directGuestUnavailable =
  'This person cannot be added directly. Enter their full email address to send an invitation link.';

export const setWorkspaceCreationGrant = (
  actorAccountId: string,
  targetAccountId: string,
  allowed: boolean
) =>
  database.transaction().execute(async (tx) => {
    // Workspace creation locks the same account before checking the policy.
    const target = await tx
      .selectFrom('accounts')
      .select('status')
      .where('id', '=', targetAccountId)
      .forUpdate()
      .executeTakeFirst();
    if (!target) return { type: 'missing' } as const;
    if (allowed && target.status !== AccountStatus.Active) {
      return { type: 'inactive' } as const;
    }

    const previous = await readWorkspaceCreationGrant(targetAccountId, tx);
    if (previous.allowed === allowed) {
      return { type: 'success', grant: previous } as const;
    }

    const grant = await tx
      .insertInto('workspace_creation_audit')
      .values({
        target_account_id: targetAccountId,
        allowed,
        changed_by: actorAccountId,
      })
      .returning([
        'allowed',
        'changed_by as changedBy',
        'changed_at as changedAt',
      ])
      .executeTakeFirstOrThrow();
    return { type: 'success', grant } as const;
  });

const readSpacePolicyMember = (
  { id, user }: WorkspaceContext,
  db: Kysely<DatabaseSchema>,
  lock?: 'creation' | 'policy'
) => {
  const member = db
    .selectFrom('workspaces')
    .innerJoin('users', 'users.workspace_id', 'workspaces.id')
    .select([
      'workspaces.space_creation_admins_only as adminsOnly',
      'users.role',
    ])
    .where('workspaces.id', '=', id)
    .where('workspaces.status', '=', WorkspaceStatus.Active)
    .where('users.id', '=', user.id)
    .where('users.account_id', '=', user.accountId)
    .where('users.status', '=', UserStatus.Active);
  if (lock === 'policy') return member.forUpdate().executeTakeFirst();
  if (lock === 'creation') return member.forShare().executeTakeFirst();
  return member.executeTakeFirst();
};

export const canCreateSpace = async (
  workspace: WorkspaceContext,
  trx?: Transaction<DatabaseSchema>
) => {
  const member = await readSpacePolicyMember(
    workspace,
    trx ?? database,
    trx ? 'creation' : undefined
  );
  if (!member) return false;
  const role = member.role as WorkspaceRole;
  if (!hasWorkspaceRole(role, 'collaborator')) return false;
  const { spaceCreation, allowedSpaceCreatorUserIds } = config.workspace;
  const admin = hasWorkspaceRole(role, 'admin');
  if ((member.adminsOnly || spaceCreation === 'admins') && !admin) return false;
  return (
    spaceCreation !== 'allowlist' ||
    allowedSpaceCreatorUserIds.includes(workspace.user.id)
  );
};

export const readSpaceCreationPolicy = async (workspace: WorkspaceContext) => {
  const member = await readSpacePolicyMember(workspace, database);
  if (!member || !hasWorkspaceRole(member.role as WorkspaceRole, 'admin')) {
    return null;
  }
  return {
    adminsOnly: member.adminsOnly,
    serverPolicy: config.workspace.spaceCreation,
  };
};

export const setSpaceCreationPolicy = (
  workspace: WorkspaceContext,
  adminsOnly: boolean
) =>
  database.transaction().execute(async (trx) => {
    // Space creation locks these same rows until it commits.
    const member = await readSpacePolicyMember(workspace, trx, 'policy');
    if (!member || !hasWorkspaceRole(member.role as WorkspaceRole, 'admin')) {
      return null;
    }
    if (member.adminsOnly !== adminsOnly) {
      await trx
        .updateTable('workspaces')
        .set({
          space_creation_admins_only: adminsOnly,
          updated_at: new Date(),
          updated_by: workspace.user.accountId,
        })
        .where('id', '=', workspace.id)
        .execute();
    }
    return {
      adminsOnly,
      serverPolicy: config.workspace.spaceCreation,
      changed: member.adminsOnly !== adminsOnly,
    };
  });
