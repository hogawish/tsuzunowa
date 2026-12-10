import { Migration, sql } from 'kysely';

export const createBrowseSaveReceipts: Migration = {
  up: async (db) => {
    await db.schema
      .createTable('browse_save_receipts')
      .addColumn('workspace_id', 'varchar(30)', (col) => col.notNull())
      .addColumn('user_id', 'varchar(30)', (col) => col.notNull())
      .addColumn('operation_id', 'uuid', (col) => col.notNull())
      .addColumn('document_id', 'varchar(30)', (col) =>
        col.notNull().references('nodes.id').onDelete('cascade')
      )
      .addColumn('request_hash', 'char(64)', (col) => col.notNull())
      .addColumn('revision', 'bigint', (col) => col.notNull())
      .addColumn('created_at', 'timestamptz', (col) =>
        col.notNull().defaultTo(sql`now()`)
      )
      .addPrimaryKeyConstraint('browse_save_receipts_pkey', [
        'workspace_id',
        'user_id',
        'operation_id',
      ])
      .execute();
    await db.schema
      .createIndex('browse_save_receipts_document_idx')
      .on('browse_save_receipts')
      .column('document_id')
      .execute();
    await db.schema
      .createIndex('browse_save_receipts_created_at_idx')
      .on('browse_save_receipts')
      .column('created_at')
      .execute();
  },
  down: async (db) => {
    await db.schema.dropTable('browse_save_receipts').execute();
  },
};
