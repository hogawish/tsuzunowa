import { Migration } from 'kysely';

export const createFinishedChangesTable: Migration = {
  up: async (db) => {
    await db.schema
      .createTable('finished_changes')
      .addColumn('id', 'text', (col) => col.primaryKey().notNull())
      .addColumn('result', 'text', (col) => col.notNull())
      .addColumn('created_at', 'text', (col) => col.notNull())
      .execute();
  },
  down: async (db) => {
    await db.schema.dropTable('finished_changes').execute();
  },
};
