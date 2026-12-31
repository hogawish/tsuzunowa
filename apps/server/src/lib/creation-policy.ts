import type { Kysely, Transaction } from 'kysely';

import {
  AccountStatus,
  hasWorkspaceRole,
  type SpaceCreationMode,
  type SpaceCreationOutput,
  UserStatus,
  type WorkspaceKind,
  type WorkspaceRole,
  WorkspaceStatus,
  openWorkspaceStatuses,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import { isServerOperator } from '@colanode/server/lib/server-operators';
import type { WorkspaceContext } from '@colanode/server/types/api';

export const canManageWorkspaceCreation = async (accountId: string) => {
  if (
    config.workspace.creation !== 'managed' ||
    !(await isServerOperator(accountId))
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

/**
 * Server operators may create Workspaces until someone revokes it. A default
 * has no recorded change, so `changedAt` is null.
 */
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
  return (
    change ?? {
      allowed: await isServerOperator(accountId, db),
      changedBy: null,
      changedAt: null,
    }
  );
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
      'workspaces.space_creation_selected as selected',
      'workspaces.status',
      'users.role',
    ])
    .where('workspaces.id', '=', id)
    .where('workspaces.status', 'in', openWorkspaceStatuses)
    .where('users.id', '=', user.id)
    .where('users.account_id', '=', user.accountId)
    .where('users.status', '=', UserStatus.Active);
  if (lock === 'policy') return member.forUpdate().executeTakeFirst();
  if (lock === 'creation') return member.forShare().executeTakeFirst();
  return member.executeTakeFirst();
};

const modeOf = (workspace: {
  adminsOnly: boolean;
  selected: boolean;
}): SpaceCreationMode =>
  !workspace.adminsOnly
    ? 'members'
    : workspace.selected
      ? 'selected'
      : 'admins';

const serverAllowsSpaceCreation = (userId: string, admin: boolean) => {
  const { spaceCreation, allowedSpaceCreatorUserIds } = config.workspace;
  switch (spaceCreation) {
    case 'members':
      return true;
    case 'admins':
      return admin;
    case 'allowlist':
      return allowedSpaceCreatorUserIds.includes(userId);
  }
};

/** The one rule for who may create a space, given what is stored about them. */
export const allowsSpaceCreation = (member: {
  userId: string;
  role: WorkspaceRole;
  adminsOnly: boolean;
  selected: boolean;
  chosen: boolean;
}) => {
  if (!hasWorkspaceRole(member.role, 'collaborator')) return false;
  const admin = hasWorkspaceRole(member.role, 'admin');
  const mode = modeOf(member);
  return (
    (admin || mode === 'members' || (mode === 'selected' && member.chosen)) &&
    serverAllowsSpaceCreation(member.userId, admin)
  );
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
  // Its spaces come with it. Who may add others is asked once it is open.
  if (member.status === WorkspaceStatus.Moving) return true;
  // A statement of its own: after waiting for the lock above, it sees who was
  // removed in the meantime.
  const chosen = await (trx ?? database)
    .selectFrom('workspace_space_creators')
    .select('user_id')
    .where('user_id', '=', workspace.user.id)
    .where('workspace_id', '=', workspace.id)
    .executeTakeFirst();
  return allowsSpaceCreation({
    userId: workspace.user.id,
    role: member.role as WorkspaceRole,
    adminsOnly: member.adminsOnly,
    selected: member.selected,
    chosen: !!chosen,
  });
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

/** Older apps know two of the three modes. */
export const setSpaceCreationPolicy = async (
  workspace: WorkspaceContext,
  adminsOnly: boolean
) => {
  const result = await setSpaceCreationMode(
    workspace,
    adminsOnly ? 'admins' : 'members'
  );
  return (
    result && {
      adminsOnly,
      serverPolicy: config.workspace.spaceCreation,
      changed: result.changed,
    }
  );
};

export const setSpaceCreationMode = (
  workspace: WorkspaceContext,
  mode: SpaceCreationMode
) =>
  database.transaction().execute(async (trx) => {
    // Space creation locks these same rows until it commits.
    const member = await readSpacePolicyMember(workspace, trx, 'policy');
    if (!member || !hasWorkspaceRole(member.role as WorkspaceRole, 'admin')) {
      return null;
    }
    const changed = modeOf(member) !== mode;
    if (changed) {
      await trx
        .updateTable('workspaces')
        .set({
          space_creation_admins_only: mode !== 'members',
          space_creation_selected: mode === 'selected',
          updated_at: new Date(),
          updated_by: workspace.user.accountId,
        })
        .where('id', '=', workspace.id)
        .execute();
    }
    return { changed };
  });

/** Null when the reader does not administer the workspace. */
export const readSpaceCreation = async (
  workspace: WorkspaceContext
): Promise<SpaceCreationOutput | null> => {
  const member = await readSpacePolicyMember(workspace, database);
  if (!member || !hasWorkspaceRole(member.role as WorkspaceRole, 'admin')) {
    return null;
  }
  const rows = await database
    .selectFrom('users')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .leftJoin(
      'workspace_space_creators as creator',
      'creator.user_id',
      'users.id'
    )
    .select([
      'users.id',
      'users.name',
      'users.custom_name',
      'users.email',
      'accounts.status as account_status',
      'creator.user_id as chosen',
    ])
    .where('users.workspace_id', '=', workspace.id)
    .where('users.role', '=', 'collaborator')
    .where('users.status', '=', UserStatus.Active)
    .orderBy('users.name')
    .orderBy('users.id')
    .execute();
  const people = rows.map((row) => ({
    chosen: row.chosen !== null,
    suspended: row.account_status === AccountStatus.Suspended,
    person: {
      userId: row.id,
      name: row.custom_name || row.name,
      email: row.email,
    },
  }));
  return {
    mode: modeOf(member),
    serverPolicy: config.workspace.spaceCreation,
    people: people
      .filter(({ chosen }) => chosen)
      .map(({ person, suspended }) => ({
        ...person,
        suspended,
        blockedByServer: !serverAllowsSpaceCreation(person.userId, false),
      })),
    candidates: people
      .filter(({ chosen, suspended }) => !chosen && !suspended)
      .map(({ person }) => person),
  };
};

/** Lets one collaborator create spaces, or ends that. */
export const setSpaceCreator = (
  workspace: WorkspaceContext,
  userId: string,
  allowed: boolean
): Promise<
  | 'changed'
  | 'unchanged'
  | 'forbidden'
  | 'missing'
  | 'not-collaborator'
  | 'suspended'
> =>
  database.transaction().execute(async (trx) => {
    // Space creation locks these same rows until it commits.
    const member = await readSpacePolicyMember(workspace, trx, 'policy');
    if (!member || !hasWorkspaceRole(member.role as WorkspaceRole, 'admin')) {
      return 'forbidden';
    }
    if (!allowed) {
      const removed = await trx
        .deleteFrom('workspace_space_creators')
        .where('user_id', '=', userId)
        .where('workspace_id', '=', workspace.id)
        .returning('user_id')
        .executeTakeFirst();
      return removed ? 'changed' : 'unchanged';
    }
    // Hold their role and account, so that neither ends unnoticed meanwhile.
    const target = await trx
      .selectFrom('users')
      .innerJoin('accounts', 'accounts.id', 'users.account_id')
      .select(['users.role', 'users.status', 'accounts.status as account'])
      .where('users.id', '=', userId)
      .where('users.workspace_id', '=', workspace.id)
      .forShare()
      .executeTakeFirst();
    if (!target || target.status !== UserStatus.Active) return 'missing';
    if (target.role !== 'collaborator') return 'not-collaborator';
    if (target.account === AccountStatus.Suspended) return 'suspended';
    const added = await trx
      .insertInto('workspace_space_creators')
      .values({
        user_id: userId,
        workspace_id: workspace.id,
        added_by: workspace.user.accountId,
      })
      .onConflict((conflict) => conflict.column('user_id').doNothing())
      .returning('user_id')
      .executeTakeFirst();
    return added ? 'changed' : 'unchanged';
  });
