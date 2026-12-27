import { sql } from 'kysely';

import { database } from '@colanode/server/data/database';
import { createLogger } from '@colanode/server/lib/logger';

import { traffic, usageEnabled } from './collector';
import { maintainUsage, saveTraffic } from './history';
import { saveReadings } from './measurements';
import { Readings } from './readings';
import { type LiveCounts, startSampler } from './sampler';

const logger = createLogger('server:usage');

/** Enough to find the cause, without what the statement was about. */
const reason = (error: unknown) => ({
  code: (error as { code?: unknown } | null)?.code ?? null,
});

export const startUsageHistory = (live: LiveCounts) => {
  const enabled = usageEnabled();
  const readings = new Readings();
  let writing: Promise<unknown> | undefined;
  let maintaining = false;

  const flushTraffic = async () => {
    const { rows, overflow } = traffic.drain();
    if (overflow)
      logger.warn('Usage scope limit reached; some detail was omitted');
    if (!rows.length) return;
    try {
      await database.transaction().execute(async (trx) => {
        await sql`SET LOCAL statement_timeout='5s'`.execute(trx);
        await saveTraffic(trx, rows);
      });
    } catch (error) {
      // A lost commit acknowledgement is ambiguous. Never double count by
      // replaying a batch on an unknown outcome.
      logger.warn(reason(error), 'Usage write failed; history may have a gap');
    }
  };
  const flushReadings = async () => {
    const rows = readings.drain();
    if (!rows.length) return;
    try {
      await database.transaction().execute(async (trx) => {
        await sql`SET LOCAL statement_timeout='5s'`.execute(trx);
        await saveReadings(trx, rows);
      });
    } catch (error) {
      // A reading is the same row each time, so it can be written again.
      readings.restore(rows);
      logger.warn(
        reason(error),
        'Could not write server readings; trying again'
      );
    }
  };
  const flush = () =>
    (writing ??= Promise.all([flushTraffic(), flushReadings()]).finally(() => {
      writing = undefined;
    }));
  const maintain = async () => {
    if (maintaining) return;
    maintaining = true;
    try {
      await maintainUsage(database, new Date(), enabled);
    } catch (error) {
      logger.warn(
        reason(error),
        'Usage maintenance failed; history may be incomplete'
      );
    } finally {
      maintaining = false;
    }
  };
  // Expire previously collected history even after collection is disabled.
  const cleanup = setInterval(maintain, enabled ? 300000 : 3600000);
  cleanup.unref();
  if (!enabled) return () => clearInterval(cleanup);
  const timer = setInterval(flush, 60000);
  timer.unref();
  const stopSampler = startSampler(database, readings, live, (error) =>
    logger.warn(
      reason(error),
      'A server reading failed; history may have a gap'
    )
  );
  void maintain();
  return async () => {
    clearInterval(cleanup);
    clearInterval(timer);
    await stopSampler();
    await writing;
    await flush();
  };
};
