import { Migration } from 'kysely';

export const createKeptValuesTable: Migration = {
  up: async (db) => {
    await db.schema
      .createTable('kept_values')
      .addColumn('node_id', 'text', (col) => col.notNull())
      .addColumn('place', 'text', (col) => col.notNull())
      .addColumn('base', 'text')
      .addColumn('mine', 'text')
      .addColumn('created_at', 'text', (col) => col.notNull())
      .addPrimaryKeyConstraint('kept_values_pkey', ['node_id', 'place'])
      .execute();
  },
  down: async (db) => {
    await db.schema.dropTable('kept_values').execute();
  },
};
