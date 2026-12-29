import type { Kysely } from 'kysely';

import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';

export const setupLinkEnabled = () =>
  config.administration.setupLink ??
  process.env.TSUZUNOWA_SETUP_LINK === 'true';

/**
 * What the server is waiting for, if anything. A server with an account is
 * never waiting, whatever is stored: people who can already sign in must not be
 * shut out, for example after a backup was restored.
 */
export const readWaiting = async (db: Kysely<DatabaseSchema> = database) => {
  const row = await db
    .selectFrom('server_setup')
    .select('token_hash')
    .where('id', '=', 1)
    .where('state', '=', 'waiting')
    .where((eb) => eb.not(eb.exists(eb.selectFrom('accounts').select('id'))))
    .executeTakeFirst();
  return row?.token_hash ?? null;
};

/** Whether nobody can register until the first operator has. */
export const isAwaitingSetup = async (): Promise<boolean> =>
  setupLinkEnabled() && (await readWaiting()) !== null;
