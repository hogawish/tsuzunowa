import { sql } from 'kysely';

import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { createLogger } from '@colanode/server/lib/logger';

const logger = createLogger('server:access-history');
const cleanupIntervalMs = 5 * 60_000;
const cleanupBatchSize = 5_000;

export const expireAccessHistory = (
  retentionDays = config.administration.accessHistoryRetentionDays
) =>
  database.transaction().execute(async (trx) => {
    await sql`set local statement_timeout = '5s'`.execute(trx);
    const lock = await sql<{ acquired: boolean }>`
      select pg_try_advisory_xact_lock(743128, 60) as acquired
    `.execute(trx);
    if (!lock.rows[0]?.acquired) return;
    // Elapsed hours, regardless of the time zone of the database session.
    await sql`
      delete from access_history where sequence in (
        select sequence from access_history
        where occurred_at <
          statement_timestamp() - ${retentionDays * 24} * interval '1 hour'
        order by occurred_at
        limit ${cleanupBatchSize}
      )
    `.execute(trx);
  });

/**
 * Some server operators are named in the configuration, not in the database.
 * Their changes take effect when the server starts, so that is when they are
 * recorded. The first start only remembers who they are. A trigger records the
 * operators in the database, and whoever is one there gains and loses nothing
 * through the configuration.
 */
export const recordServerOperators = (
  operators: readonly string[] = config.administration.operatorAccountIds
) =>
  database.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(743128, 61)`.execute(trx);
    const current = [...new Set(operators)].sort();
    const state = await trx
      .selectFrom('access_history_state')
      .select('value')
      .where('key', '=', 'operators')
      .executeTakeFirst();
    const previous = (state?.value as string[] | undefined) ?? current;
    const operator = JSON.stringify({ role: 'operator' });
    const stored = await trx
      .selectFrom('server_operators')
      .select('account_id')
      .execute();
    const changes = [
      ...current
        .filter((id) => !previous.includes(id))
        .map((id) => ({ id, action: 'added' as const, after: operator })),
      ...previous
        .filter((id) => !current.includes(id))
        .map((id) => ({ id, action: 'removed' as const, before: operator })),
    ].filter(({ id }) => !stored.some((row) => row.account_id === id));
    if (changes.length)
      await trx
        .insertInto('access_history')
        .values(
          changes.map(({ id, action, ...state }) => ({
            actor_type: 'server',
            actor_source: 'configuration',
            kind: 'server_operator',
            action,
            subject_type: 'account',
            subject_id: id,
            subject_account_id: id,
            target_type: 'server',
            ...state,
          }))
        )
        .execute();
    if (!state || current.join() !== previous.join())
      await trx
        .insertInto('access_history_state')
        .values({ key: 'operators', value: JSON.stringify(current) })
        .onConflict((conflict) =>
          conflict.column('key').doUpdateSet({ value: JSON.stringify(current) })
        )
        .execute();
  });

export const startAccessHistory = () => {
  let running: Promise<void> | undefined;
  const run = (work: () => Promise<void>) => {
    running ??= work()
      .catch((error: unknown) => {
        logger.warn(error, 'Could not maintain the access history');
      })
      .finally(() => {
        running = undefined;
      });
  };
  const interval = setInterval(
    () => run(expireAccessHistory),
    cleanupIntervalMs
  );
  interval.unref();
  run(async () => {
    await recordServerOperators();
    await expireAccessHistory();
  });
  return async () => {
    clearInterval(interval);
    await running;
  };
};
