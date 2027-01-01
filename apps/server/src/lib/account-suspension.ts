import { sql, type Kysely, type Transaction } from 'kysely';

import {
  AccountStatus,
  hasWorkspaceRole,
  UserStatus,
  WorkspaceStatus,
  type WorkspaceRole,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { recordAgentEvent } from '@colanode/server/lib/agent-keys';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';
import { eventBus } from '@colanode/server/lib/event-bus';
import { stopMemberPageOperations } from '@colanode/server/lib/notion-page-transfer';
import {
  lockServerOperators,
  readServerOperatorIds,
} from '@colanode/server/lib/server-operators';

type Tx = Transaction<DatabaseSchema>;

export type OwnedWorkspace = { id: string; name: string };

export type SuspendAccountResult =
  | { type: 'success'; alreadySuspended: boolean; suspendedAt: Date }
  | { type: 'denied' | 'self' | 'not-found' | 'last-operator' }
  | { type: 'only-owner'; workspaces: OwnedWorkspace[] };

export type ResumeAccountResult =
  | { type: 'success' }
  | { type: 'denied' | 'not-suspended' | 'retired' };

const SYNC_STOPPED =
  'Automatic sync stopped: the account it ran as was suspended.';
const MAX_ATTEMPTS = 5;

// A suspension touches everything the account is using, so it can meet work in
// progress that locked the same rows in another order. PostgreSQL then ends
// one of the two, and starting over is safe because nothing was stored.
export const withRetry = async <T>(
  work: (tx: Tx) => Promise<T>
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await database.transaction().execute(work);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if ((code !== '40P01' && code !== '40001') || attempt === MAX_ATTEMPTS)
        throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 50));
    }
  }
};

/**
 * The status to show and act on where the suspension itself is not to be told.
 * For a query on `accounts`.
 */
export const accountStatusBeforeSuspension = sql<AccountStatus>`
  CASE WHEN accounts.status = ${sql.lit(AccountStatus.Suspended)} THEN coalesce(
    (SELECT previous_status FROM account_suspensions
      WHERE account_id = accounts.id AND resumed_at IS NULL),
    ${sql.lit(AccountStatus.Active)}
  ) ELSE accounts.status END`;

/**
 * Accounts that `account-case-repair` put aside. They belong to nobody, and
 * only its undo may bring one back.
 */
export const retiredAccountIds = (db: Kysely<DatabaseSchema>) =>
  db
    .selectFrom('account_case_repairs')
    .select('source_id')
    .where('undone_at', 'is', null);

/**
 * Whether a role would give a suspended person more than they have now. Their
 * role can still be lowered, and they can be removed.
 */
export const isRaisedWhileSuspended = async (
  tx: Tx,
  member: { account_id: string; role: WorkspaceRole; status: UserStatus },
  role: WorkspaceRole
): Promise<boolean> => {
  if (
    role === 'none' ||
    (member.status === UserStatus.Active && hasWorkspaceRole(member.role, role))
  )
    return false;
  // The lock makes this change and a suspension wait for each other.
  const account = await tx
    .selectFrom('accounts')
    .select('status')
    .where('id', '=', member.account_id)
    .forShare()
    .executeTakeFirst();
  return account?.status === AccountStatus.Suspended;
};

/**
 * Shared Workspaces that nobody else can manage as an owner, by account. An
 * owner who has not signed up yet or is suspended does not count.
 */
export const findOnlyOwnedWorkspaces = async (
  db: Kysely<DatabaseSchema>,
  accountIds: string[]
): Promise<Map<string, OwnedWorkspace[]>> => {
  const owned = new Map<string, OwnedWorkspace[]>();
  if (accountIds.length === 0) return owned;
  const rows = await db
    .selectFrom('users as owner')
    .innerJoin('workspaces as workspace', 'workspace.id', 'owner.workspace_id')
    .select(['owner.account_id', 'workspace.id', 'workspace.name'])
    .where('owner.account_id', 'in', accountIds)
    .where('owner.role', '=', 'owner')
    .where('owner.status', '=', UserStatus.Active)
    .where('workspace.status', 'not in', [
      WorkspaceStatus.Inactive,
      WorkspaceStatus.Moving,
    ])
    // Workspaces made before kinds existed have none and may be shared.
    .where('workspace.kind', 'is distinct from', 'personal')
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('users as other')
            .innerJoin('accounts', 'accounts.id', 'other.account_id')
            .select('other.id')
            .whereRef('other.workspace_id', '=', 'workspace.id')
            .whereRef('other.account_id', '!=', 'owner.account_id')
            .where('other.role', '=', 'owner')
            .where('other.status', '=', UserStatus.Active)
            .where('accounts.status', '=', AccountStatus.Active)
        )
      )
    )
    .orderBy('workspace.name')
    .orderBy('workspace.id')
    .execute();
  for (const { account_id, id, name } of rows)
    owned.set(account_id, [...(owned.get(account_id) ?? []), { id, name }]);
  return owned;
};

/**
 * Everything the account could act through, other than signing in. The keys are
 * revoked rather than paused, so resuming the account does not return them.
 */
const revokeAccess = async (
  tx: Tx,
  accountId: string,
  actorId: string | null,
  now: Date
) => {
  const devices = await tx
    .deleteFrom('devices')
    .where('account_id', '=', accountId)
    .returning('id')
    .execute();

  for (const table of ['agent_keys', 'agent_management_keys'] as const) {
    const keys = await tx
      .updateTable(table)
      .set({ revoked_at: now })
      .where('account_id', '=', accountId)
      .where('revoked_at', 'is', null)
      .returning(['id', 'workspace_id'])
      .execute();
    if (!actorId) continue;
    for (const key of keys)
      await recordAgentEvent(
        tx,
        key.id,
        key.workspace_id,
        actorId,
        table === 'agent_keys' ? 'revoked' : 'management.revoked'
      );
  }
  await tx
    .updateTable('agent_membership_delegations')
    .set({ enabled: false, changed_at: now })
    .where('account_id', '=', accountId)
    .where('enabled', '=', true)
    .execute();

  const members = await tx
    .selectFrom('users')
    .select('id')
    .where('account_id', '=', accountId)
    .execute();
  const memberIds = members.map((member) => member.id);
  if (memberIds.length > 0) {
    await tx
      .updateTable('notion_sync_targets')
      .set({
        policy: 'off',
        version: sql`version + 1`,
        config: sql`config || ${JSON.stringify({ stopReason: SYNC_STOPPED })}::jsonb`,
      })
      .where('actor_id', 'in', memberIds)
      .where('policy', '!=', 'off')
      .execute();
    await tx
      .updateTable('notion_migration_runs')
      .set({ status: 'paused', error: SYNC_STOPPED, updated_at: now })
      .where('actor_id', 'in', memberIds)
      .where('kind', '=', 'sync')
      .where('status', 'in', ['queued', 'running'])
      .execute();
    await tx
      .updateTable('notion_migration_runs')
      .set({
        status: 'paused',
        error: 'Stopped: the account that started this run was suspended.',
        updated_at: now,
      })
      .where('actor_id', 'in', memberIds)
      .where('status', 'in', ['queued', 'running'])
      .execute();
    await stopMemberPageOperations(tx, memberIds);
  }
  return devices;
};

/**
 * Suspends an account and ends everything it is using, as one change.
 *
 * `actorId` is null when the server's command line applies a suspension.
 */
export const suspendAccount = async (input: {
  accountId: string;
  actorId: string | null;
  confirmOnlyOwner?: boolean;
}): Promise<SuspendAccountResult> => {
  const { accountId, actorId } = input;

  const result = await withRetry(async (tx) => {
    await lockServerOperators(tx);
    const operators = await readServerOperatorIds(tx);
    // Requests made with a key lock the key first and its account second.
    for (const table of ['agent_keys', 'agent_management_keys'] as const)
      await tx
        .selectFrom(table)
        .select('id')
        .where('account_id', '=', accountId)
        .where('revoked_at', 'is', null)
        .orderBy('id')
        .forUpdate()
        .execute();

    // Every suspension waits for the one before it, so two operators who
    // suspend each other, or two owners of one Workspace, are handled one after
    // the other. The order of these locks is for other work on accounts.
    const accounts = await tx
      .selectFrom('accounts')
      .select(['id', 'status'])
      .where('id', 'in', [
        ...new Set([accountId, ...operators, ...(actorId ? [actorId] : [])]),
      ])
      .orderBy('id')
      .forUpdate()
      .execute();

    if (actorId && !(await canDelegateManagement(tx, actorId, null)))
      return { type: 'denied' } as const;
    if (actorId === accountId) return { type: 'self' } as const;
    const target = accounts.find((account) => account.id === accountId);
    if (!target) return { type: 'not-found' } as const;

    const now = new Date();
    if (target.status === AccountStatus.Suspended) {
      const open = await tx
        .selectFrom('account_suspensions')
        .select('suspended_at')
        .where('account_id', '=', accountId)
        .where('resumed_at', 'is', null)
        .executeTakeFirst();
      return {
        type: 'success',
        alreadySuspended: true,
        suspendedAt: open?.suspended_at ?? now,
        devices: await revokeAccess(tx, accountId, actorId, now),
      } as const;
    }

    if (
      operators.includes(accountId) &&
      !accounts.some(
        (account) =>
          account.id !== accountId &&
          operators.includes(account.id) &&
          account.status === AccountStatus.Active
      )
    )
      return { type: 'last-operator' } as const;
    if (!input.confirmOnlyOwner) {
      const workspaces = (await findOnlyOwnedWorkspaces(tx, [accountId])).get(
        accountId
      );
      if (workspaces) return { type: 'only-owner', workspaces } as const;
    }

    await tx
      .insertInto('account_suspensions')
      .values({
        account_id: accountId,
        previous_status: target.status,
        suspended_by: actorId,
        suspended_at: now,
      })
      .execute();
    await tx
      .updateTable('accounts')
      .set({ status: AccountStatus.Suspended, updated_at: now })
      .where('id', '=', accountId)
      .execute();
    return {
      type: 'success',
      alreadySuspended: false,
      suspendedAt: now,
      devices: await revokeAccess(tx, accountId, actorId, now),
    } as const;
  });

  if (result.type !== 'success') return result;
  const { devices, ...success } = result;
  for (const device of devices)
    eventBus.publish({
      type: 'device.deleted',
      accountId,
      deviceId: device.id,
      reason: 'account-suspended',
    });
  return success;
};

/**
 * Lets the account sign in again, in the state it had before. Its sessions,
 * Agent keys and automatic Notion syncs have ended and are set up anew.
 */
export const resumeAccount = async (input: {
  accountId: string;
  actorId: string;
}): Promise<ResumeAccountResult> => {
  const { accountId, actorId } = input;
  return withRetry(async (tx) => {
    const accounts = await tx
      .selectFrom('accounts')
      .select(['id', 'status'])
      .where('id', 'in', [...new Set([accountId, actorId])])
      .orderBy('id')
      .forUpdate()
      .execute();
    if (!(await canDelegateManagement(tx, actorId, null)))
      return { type: 'denied' };
    const target = accounts.find((account) => account.id === accountId);
    if (target?.status !== AccountStatus.Suspended)
      return { type: 'not-suspended' };
    if (
      await retiredAccountIds(tx)
        .where('source_id', '=', accountId)
        .executeTakeFirst()
    )
      return { type: 'retired' };

    const now = new Date();
    // The database keeps an account suspended until its record is closed.
    const suspension = await tx
      .updateTable('account_suspensions')
      .set({ resumed_by: actorId, resumed_at: now })
      .where('account_id', '=', accountId)
      .where('resumed_at', 'is', null)
      .returning('previous_status')
      .executeTakeFirst();
    await tx
      .updateTable('accounts')
      .set({
        status: suspension?.previous_status ?? AccountStatus.Unverified,
        updated_at: now,
      })
      .where('id', '=', accountId)
      .execute();
    return { type: 'success' };
  });
};
