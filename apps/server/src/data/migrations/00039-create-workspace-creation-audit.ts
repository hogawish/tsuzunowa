import { Migration, sql } from 'kysely';

export const createWorkspaceCreationAudit: Migration = {
  up: async (db) => {
    await db.schema
      .createTable('workspace_creation_audit')
      .addColumn('sequence', 'bigserial', (col) => col.primaryKey())
      .addColumn('target_account_id', 'varchar(30)', (col) => col.notNull())
      .addColumn('allowed', 'boolean', (col) => col.notNull())
      .addColumn('changed_by', 'varchar(30)', (col) => col.notNull())
      .addColumn('changed_at', 'timestamptz', (col) =>
        col.notNull().defaultTo(sql`now()`)
      )
      .execute();

    await db.schema
      .createIndex('workspace_creation_audit_account_sequence')
      .on('workspace_creation_audit')
      .columns(['target_account_id', 'sequence'])
      .execute();
  },
  down: async (db) => {
    await db.schema.dropTable('workspace_creation_audit').execute();
  },
};
