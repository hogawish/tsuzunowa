import { sql } from 'kysely';

import { database } from '@colanode/server/data/database';
import { createLogger } from '@colanode/server/lib/logger';
import { traffic, usageEnabled } from './collector';
import { maintainUsage, saveTraffic } from './history';

const logger = createLogger('server:usage');

export const startUsageHistory = () => {
  const enabled = usageEnabled();
  let writing: Promise<void> | undefined;
  let maintaining = false;
  const flush = async () => {
    if (writing) return writing;
    const { rows, overflow } = traffic.drain();
    if (overflow)
      logger.warn('Usage scope limit reached; some detail was omitted');
    if (!rows.length) return;
    writing = database
      .transaction()
      .execute(async (trx) => {
        await sql`SET LOCAL statement_timeout='5s'`.execute(trx);
        await saveTraffic(trx, rows);
      })
      .catch(() => {
        // A lost commit acknowledgement is ambiguous. Never double count by
        // replaying a batch on an unknown outcome.
        logger.warn('Usage traffic write failed; history may have a gap');
      })
      .finally(() => {
        writing = undefined;
      });
    return writing;
  };
  const maintain = async () => {
    if (maintaining) return;
    maintaining = true;
    try {
      await maintainUsage(database, new Date(), enabled);
    } catch {
      logger.warn('Usage maintenance failed; history may be incomplete');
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
  void maintain();
  return async () => {
    clearInterval(cleanup);
    clearInterval(timer);
    await writing;
    await flush();
  };
};
