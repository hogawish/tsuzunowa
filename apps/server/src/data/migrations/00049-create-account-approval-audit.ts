import type { Migration } from 'kysely';

export const createAccountApprovalAudit: Migration = {
  up: async (db) => {
    await db.schema
      .createTable('account_approval_audit')
      .addColumn('sequence', 'bigserial', (col) => col.primaryKey())
      .addColumn('target_account_id', 'varchar(30)', (col) =>
        col.notNull().unique()
      )
      .addColumn('approved_by', 'varchar(30)', (col) => col.notNull())
      .addColumn('approved_at', 'timestamptz', (col) => col.notNull())
      .execute();
    await db.schema
      .createIndex('account_approval_audit_time_idx')
      .on('account_approval_audit')
      .column('approved_at')
      .execute();
  },
  down: async (db) => {
    await db.schema.dropTable('account_approval_audit').execute();
  },
};
