import { sql, type Migration } from 'kysely';

const tables = ['node_updates', 'document_updates'] as const;

/**
 * When the server got an edit. `created_at` is when it was made, by the clock
 * of the device. Edits from before this have none and count from when they
 * were made, as they did.
 */
export const addUpdateReceivedAt: Migration = {
  up: async (db) => {
    // Neither statement goes through the rows. Waiting for the table would
    // hold back every writer behind it.
    await sql`set local lock_timeout = '2s'`.execute(db);
    for (const table of tables) {
      await sql`alter table ${sql.table(table)}
        add column received_at timestamptz`.execute(db);
      // Together with the column, the rows there are would get this as well.
      await sql`alter table ${sql.table(table)}
        alter column received_at set default now()`.execute(db);
    }
  },
  down: async (db) => {
    for (const table of tables)
      await db.schema.alterTable(table).dropColumn('received_at').execute();
  },
};
