import { sql, type Transaction } from 'kysely';

import type { DatabaseSchema } from '@colanode/server/data/schema';
import { holdSyncPosition } from '@colanode/server/lib/sync-position';

/**
 * Gives the history of these nodes new revisions, in the order of the old
 * ones. That brings it to devices that have already read the Space to its end.
 * The caller holds the Space, so that no later revision becomes visible first.
 */
export const renewHistory = async (
  trx: Transaction<DatabaseSchema>,
  ids: string[],
  rootId: string,
  /** Written by the caller itself, from the row as it was read. */
  exceptNodeId = ''
) => {
  for (const [table, owner, sequence] of [
    ['node_updates', 'node_id', 'node_updates_revision_sequence'],
    ['document_updates', 'document_id', 'document_updates_revision_sequence'],
  ] as const) {
    await holdSyncPosition(trx, table, rootId);
    // The copies of a body say which of its updates they were taken at.
    await sql`
      WITH moved AS (
        UPDATE ${sql.table(table)} AS target
        SET root_id = ${rootId}, revision = renumbered.revision
        FROM (
          SELECT id, former, nextval(${sequence}::regclass) AS revision FROM (
            SELECT id, revision AS former FROM ${sql.table(table)}
            WHERE ${sql.ref(owner)} = any(${ids}::varchar[])
            ORDER BY revision
          ) AS ordered
        ) AS renumbered
        WHERE target.id = renumbered.id
        RETURNING target.${sql.ref(owner)} AS owner, former, target.revision
      )
      ${
        table === 'document_updates'
          ? sql`
            UPDATE document_history SET revision = moved.revision FROM moved
            WHERE document_id = moved.owner
              AND document_history.revision = moved.former`
          : sql`SELECT count(*) FROM moved`
      }
    `.execute(trx);
  }

  // A writer that read a row before this finds its revision gone, and looks
  // up again what the person may do.
  await sql`
    UPDATE nodes SET root_id = ${rootId}, revision = latest.revision
    FROM (
      SELECT node_id, max(revision) AS revision FROM node_updates
      WHERE node_id = any(${ids}::varchar[]) GROUP BY node_id
    ) AS latest
    WHERE nodes.id = latest.node_id AND nodes.id <> ${exceptNodeId}
  `.execute(trx);
  await sql`
    UPDATE documents SET revision = latest.revision
    FROM (
      SELECT document_id, max(revision) AS revision FROM document_updates
      WHERE document_id = any(${ids}::varchar[]) GROUP BY document_id
    ) AS latest
    WHERE documents.id = latest.document_id
  `.execute(trx);
};
