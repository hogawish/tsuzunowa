import { Migration } from 'kysely';

export const createRecordResultsTables: Migration = {
  up: async (db) => {
    await db.schema
      .createTable('record_results')
      .addColumn('record_id', 'text', (col) => col.notNull().primaryKey())
      .addColumn('root_id', 'text', (col) => col.notNull())
      .addColumn('data', 'text', (col) => col.notNull())
      .execute();
    await db.schema
      .createTable('result_progress')
      .addColumn('root_id', 'text', (col) => col.notNull().primaryKey())
      .addColumn('node_revision', 'text', (col) => col.notNull())
      .addColumn('tombstone_revision', 'text', (col) => col.notNull())
      .execute();
  },
  down: async (db) => {
    await db.schema.dropTable('result_progress').execute();
    await db.schema.dropTable('record_results').execute();
  },
};
