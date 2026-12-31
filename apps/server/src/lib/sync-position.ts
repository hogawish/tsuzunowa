import { type Kysely, sql } from 'kysely';

import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';

/** As numbered in the migration that made `hold_sync_position`. */
const streams = {
  node_updates: 1,
  document_updates: 2,
  node_tombstones: 3,
  node_reactions: 4,
  node_interactions: 5,
  collaborations: 6,
  users: 7,
};

export type SyncTable = keyof typeof streams;

export type SyncPosition = {
  /** Nothing can appear at or below this revision any more. */
  revision: string;
  /** Somebody is still writing below what has been handed out. */
  isHeld: boolean;
};

const sequence = (table: SyncTable) =>
  sql`${`${table}_revision_sequence`}::regclass`;

const waiting = new Map<string, Promise<SyncPosition>>();

/**
 * How far a stream can be read without passing a change that is not committed
 * yet. The scope is the Space, or the workspace for members and their access.
 *
 * The rows have to be read afterwards, in a statement of their own. Those who
 * ask at the same moment share one answer, which is only looked up after all
 * of them have asked.
 */
export const readSyncPosition = (
  table: SyncTable,
  scope: string | null
): Promise<SyncPosition> => {
  const key = `${table} ${scope ?? ''}`;
  const shared = waiting.get(key);
  if (shared) return shared;
  const position = new Promise<SyncPosition>((resolve, reject) => {
    setImmediate(() => {
      waiting.delete(key);
      sql<{ last_revision: string; is_held: boolean }>`
        SELECT last_revision::text, is_held FROM read_sync_position(
          ${streams[table]}, ${sequence(table)}, ${scope}::text)
      `
        .execute(database)
        .then(({ rows }) =>
          resolve({
            revision: rows[0]!.last_revision,
            isHeld: rows[0]!.is_held,
          })
        )
        .catch(reject);
    });
  });
  waiting.set(key, position);
  return position;
};

/**
 * For writers that take revisions themselves. A row holds the position of its
 * stream when it gets its revision from the table.
 */
export const holdSyncPosition = (
  trx: Kysely<DatabaseSchema>,
  table: SyncTable,
  scope: string
) =>
  sql`
    SELECT hold_sync_position(${streams[table]}, ${sequence(table)}, ${scope})
  `.execute(trx);
