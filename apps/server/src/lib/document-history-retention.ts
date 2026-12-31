import { sql } from 'kysely';

import { database } from '@colanode/server/data/database';
import { createLogger } from '@colanode/server/lib/logger';

const logger = createLogger('server:document-history-retention');
const cleanupIntervalMs = 5 * 60_000;
const cleanupBatchSize = 5_000;

// Thirty elapsed days regardless of the database session's time zone.
export const documentHistoryCutoff = sql<Date>`
  statement_timestamp() - interval '720 hours'
`;

/**
 * When the server got an update. How long one is kept and shown counts from
 * here, so that what was written offline has its time as well.
 */
export const updateReceivedAt = sql<Date>`coalesce(received_at, created_at)`;

/**
 * Up to when the merge jobs may make one update out of several. The history
 * of a page or row is read from its updates, so they stay as they are for as
 * long as it is shown, and a day more for clocks that differ.
 */
export const updatesMergeCutoff = (cutoffWindow: number) =>
  new Date(Date.now() - Math.max(cutoffWindow * 1_000, 31 * 24 * 3_600_000));

export const expireDocumentHistory = () =>
  database.transaction().execute(async (trx) => {
    await sql`set local statement_timeout = '5s'`.execute(trx);
    const lock = await sql<{ acquired: boolean }>`
      select pg_try_advisory_xact_lock(743128, 3) as acquired
    `.execute(trx);
    if (!lock.rows[0]?.acquired) return;

    await sql`
      delete from document_history as history
      using (
        select document_id, revision
        from document_history
        where captured_at <= ${documentHistoryCutoff}
        order by captured_at
        limit ${cleanupBatchSize}
        for update skip locked
      ) as expired
      where history.document_id = expired.document_id
        and history.revision = expired.revision
    `.execute(trx);
  });

export const startDocumentHistoryRetention = () => {
  let running: Promise<void> | undefined;
  const expire = () => {
    running ??= expireDocumentHistory()
      .catch((error: unknown) => {
        logger.warn(error, 'Could not expire document history');
      })
      .finally(() => {
        running = undefined;
      });
  };

  const interval = setInterval(expire, cleanupIntervalMs);
  interval.unref();
  expire();
  return async () => {
    clearInterval(interval);
    await running;
  };
};
