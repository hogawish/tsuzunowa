import type { Migration } from 'kysely';

/**
 * When each operator last opened Server administration, so that the one who
 * hands over can see that the next one gets in.
 */
export const createServerOperatorVisits: Migration = {
  up: async (db) => {
    await db.schema
      .createTable('server_operator_visits')
      .addColumn('account_id', 'varchar(30)', (column) =>
        column.primaryKey().references('accounts.id').onDelete('cascade')
      )
      .addColumn('opened_at', 'timestamptz', (column) => column.notNull())
      .execute();
  },
  down: async (db) => {
    await db.schema.dropTable('server_operator_visits').execute();
  },
};
