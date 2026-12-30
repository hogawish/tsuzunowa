import { sql, type Transaction } from 'kysely';

import { AccountStatus, type ServerOperator } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { withRetry } from '@colanode/server/lib/account-suspension';
import { recordAgentEvent } from '@colanode/server/lib/agent-keys';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';
import { runAsActor } from '@colanode/server/lib/change-actor';
import { config } from '@colanode/server/lib/config';
import {
  isServerOperator,
  lockServerOperators,
  readServerOperatorIds,
} from '@colanode/server/lib/server-operators';

type Tx = Transaction<DatabaseSchema>;

const isConfigured = (accountId: string) =>
  config.administration.operatorAccountIds.includes(accountId);

/** Accounts that the configuration names but that do not exist are left out. */
export const listServerOperators = async (
  readerId: string
): Promise<ServerOperator[]> => {
  const ids = await readServerOperatorIds();
  if (ids.length === 0) return [];
  const rows = await database
    .selectFrom('accounts as account')
    .leftJoin('server_operators as stored', 'stored.account_id', 'account.id')
    .leftJoin('accounts as adder', 'adder.id', 'stored.added_by')
    .leftJoin(
      'server_operator_visits as visit',
      'visit.account_id',
      'account.id'
    )
    .select((eb) => [
      'account.id',
      'account.name',
      'account.email',
      'account.avatar',
      'account.status',
      'stored.added_by',
      'stored.added_at',
      'adder.name as adder_name',
      'visit.opened_at',
      eb
        .selectFrom('agent_management_keys as key')
        .select(sql<string>`count(*)`.as('count'))
        .whereRef('key.account_id', '=', 'account.id')
        .where('key.workspace_id', 'is', null)
        .where('key.revoked_at', 'is', null)
        .where('key.expires_at', '>', sql<Date>`now()`)
        .as('management_keys'),
    ])
    .where('account.id', 'in', ids)
    .orderBy('account.name')
    .orderBy('account.id')
    .execute();
  return rows.map((row) => {
    const fromConfiguration = isConfigured(row.id);
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      avatar: row.avatar,
      status: row.status,
      isSelf: row.id === readerId,
      fromConfiguration,
      addedBy: fromConfiguration ? null : (row.adder_name ?? row.added_by),
      addedAt: fromConfiguration ? null : (row.added_at?.toISOString() ?? null),
      openedAt: row.opened_at?.toISOString() ?? null,
      managementKeys: Number(row.management_keys),
    };
  });
};

export type AddServerOperatorResult =
  | 'added'
  | 'denied'
  | 'already'
  | 'not-active';

/** `actorId` is null for the server's command line. */
export const addServerOperator = (input: {
  accountId: string;
  actorId: string | null;
}): Promise<AddServerOperatorResult> =>
  withRetry(async (tx) => {
    const { accountId, actorId } = input;
    await lockServerOperators(tx);
    if (actorId && !(await canDelegateManagement(tx, actorId, null)))
      return 'denied';
    const account = await tx
      .selectFrom('accounts')
      .select('id')
      .where('id', '=', accountId)
      .where('status', '=', AccountStatus.Active)
      .executeTakeFirst();
    if (!account) return 'not-active';
    if (await isServerOperator(accountId, tx)) return 'already';
    await tx
      .insertInto('server_operators')
      .values({ account_id: accountId, added_by: actorId })
      .execute();
    // A visit from an earlier time says nothing about this one.
    await tx
      .deleteFrom('server_operator_visits')
      .where('account_id', '=', accountId)
      .execute();
    return 'added';
  });

/** For the server's command line. The account must exist and be able to sign in. */
export const addServerOperatorByEmail = async (address: string) => {
  const email = address.trim().toLowerCase();
  const accounts = await database
    .selectFrom('accounts')
    .select('id')
    .where((eb) => eb(eb.fn<string>('lower', ['email']), '=', email))
    .execute();
  const [account] = accounts;
  if (!account) return 'not-found';
  // Addresses that differ in capitals only, from before those were ignored.
  if (accounts.length > 1) return 'ambiguous';
  return runAsActor({ type: 'server', source: 'server-operators' }, () =>
    addServerOperator({ accountId: account.id, actorId: null })
  );
};

export type RemoveServerOperatorResult =
  | 'removed'
  | 'denied'
  | 'configured'
  | 'not-operator'
  | 'last-operator';

/**
 * The keys they made for the whole server would be refused from now on anyway.
 * They are revoked, so that they do not return with a later appointment.
 */
const revokeServerKeys = async (tx: Tx, accountId: string, actorId: string) => {
  const keys = await tx
    .updateTable('agent_management_keys')
    .set({ revoked_at: new Date() })
    .where('account_id', '=', accountId)
    .where('workspace_id', 'is', null)
    .where('revoked_at', 'is', null)
    .returning('id')
    .execute();
  for (const key of keys)
    await recordAgentEvent(tx, key.id, null, actorId, 'management.revoked');
};

export const removeServerOperator = (input: {
  accountId: string;
  actorId: string;
}): Promise<RemoveServerOperatorResult> =>
  withRetry(async (tx) => {
    const { accountId, actorId } = input;
    await lockServerOperators(tx);
    // Requests made with a key lock the key first and its account second.
    await tx
      .selectFrom('agent_management_keys')
      .select('id')
      .where('account_id', '=', accountId)
      .where('workspace_id', 'is', null)
      .where('revoked_at', 'is', null)
      .orderBy('id')
      .forUpdate()
      .execute();
    // Waits for a key that they are making right now, so that it ends as well.
    await tx
      .selectFrom('accounts')
      .select('id')
      .where('id', 'in', [...new Set([accountId, actorId])])
      .orderBy('id')
      .forUpdate()
      .execute();
    if (!(await canDelegateManagement(tx, actorId, null))) return 'denied';
    if (isConfigured(accountId)) return 'configured';
    if (!(await isServerOperator(accountId, tx))) return 'not-operator';
    // Nobody can be suspended while this holds the lock.
    const others = (await readServerOperatorIds(tx)).filter(
      (id) => id !== accountId
    );
    const other =
      others.length > 0 &&
      (await tx
        .selectFrom('accounts')
        .select('id')
        .where('id', 'in', others)
        .where('status', '=', AccountStatus.Active)
        .limit(1)
        .executeTakeFirst());
    if (!other) return 'last-operator';
    await revokeServerKeys(tx, accountId, actorId);
    await tx
      .deleteFrom('server_operators')
      .where('account_id', '=', accountId)
      .execute();
    return 'removed';
  });

export const recordServerOperatorVisit = (accountId: string) =>
  database
    .insertInto('server_operator_visits')
    .values({ account_id: accountId, opened_at: new Date() })
    .onConflict((conflict) =>
      conflict
        .column('account_id')
        .doUpdateSet((eb) => ({ opened_at: eb.ref('excluded.opened_at') }))
    )
    .execute();
