import type { Kysely } from 'kysely';

import {
  AccountStatus,
  hasWorkspaceRole,
  type WorkspaceKind,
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

export const canCreateSpace = ({ status, user }: WorkspaceContext): boolean => {
  if (
    status !== WorkspaceStatus.Active ||
    !hasWorkspaceRole(user.role, 'collaborator')
  ) {
    return false;
  }
  const { spaceCreation, allowedSpaceCreatorUserIds } = config.workspace;
  switch (spaceCreation) {
    case 'members':
      return true;
    case 'admins':
      return hasWorkspaceRole(user.role, 'admin');
    case 'allowlist':
      return allowedSpaceCreatorUserIds.includes(user.id);
  }
};
