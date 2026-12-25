import { Migration } from 'kysely';

export const createUndoneChangesTable: Migration = {
  up: async (db) => {
    await db.schema
      .createTable('undone_changes')
      .addColumn('id', 'text', (col) => col.notNull().primaryKey())
      .addColumn('data', 'text', (col) => col.notNull())
      .addColumn('created_at', 'text', (col) => col.notNull())
      .execute();
  },
  down: async (db) => {
    await db.schema.dropTable('undone_changes').execute();
  },
};
