import type { Kysely } from 'kysely';

import type { AppDatabaseSchema } from '@colanode/client/databases/app/schema';

const key = 'retry.at';

/**
 * Until when a server asked for no new request. It is stored, as the next tab
 * that takes over, or the page after a reload, has to wait for it as well.
 */
export const readRetryTime = async (
  database: Kysely<AppDatabaseSchema>,
  namespace: string
): Promise<number> => {
  const row = await database
    .selectFrom('metadata')
    .select('value')
    .where('namespace', '=', namespace)
    .where('key', '=', key)
    .executeTakeFirst();
  return Number(row?.value) || 0;
};

export const keepRetryTime = async (
  database: Kysely<AppDatabaseSchema>,
  namespace: string,
  until: number
): Promise<void> => {
  const now = new Date().toISOString();
  await database
    .insertInto('metadata')
    .values({ namespace, key, value: String(until), created_at: now })
    .onConflict((conflict) =>
      conflict
        .columns(['namespace', 'key'])
        .doUpdateSet({ value: String(until), updated_at: now })
    )
    .execute();
};
