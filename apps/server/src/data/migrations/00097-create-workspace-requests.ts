import { sql, type Migration } from 'kysely';

/**
 * Requests for a workspace, and what became of them. Each request is a row of
 * its own and stays, so this is also the record of who decided what and when.
 * It has no title or text of any page.
 */
export const createWorkspaceRequests: Migration = {
  async up(db) {
    await db.schema
      .createTable('workspace_requests')
      .addColumn('sequence', 'bigserial', (column) => column.primaryKey())
      .addColumn('id', 'varchar(36)', (column) => column.notNull().unique())
      .addColumn('account_id', 'varchar(30)', (column) => column.notNull())
      .addColumn('name', 'text', (column) => column.notNull())
      .addColumn('purpose', 'text', (column) => column.notNull())
      // The workspace on a device. Null for a new, empty one.
      .addColumn('source_id', 'text')
      .addColumn('item_count', 'bigint', (column) =>
        column.notNull().defaultTo(0)
      )
      .addColumn('file_count', 'bigint', (column) =>
        column.notNull().defaultTo(0)
      )
      .addColumn('file_bytes', 'bigint', (column) =>
        column.notNull().defaultTo(0)
      )
      .addColumn('allowed_items', 'bigint')
      .addColumn('allowed_bytes', 'bigint')
      .addColumn('state', 'text', (column) =>
        column
          .notNull()
          .check(
            sql`state IN ('waiting', 'returned', 'approved', 'moving', 'done', 'withdrawn', 'revoked')`
          )
      )
      .addColumn('reason', 'text')
      .addColumn('created_at', 'timestamptz', (column) => column.notNull())
      .addColumn('decided_by', 'varchar(30)')
      .addColumn('decided_at', 'timestamptz')
      .addColumn('ended_by', 'varchar(30)')
      .addColumn('ended_at', 'timestamptz')
      .addColumn('expires_at', 'timestamptz')
      .addColumn('workspace_id', 'varchar(30)')
      .execute();
    // One request at a time for each workspace on a device, and one for a new
    // one.
    await sql`
      CREATE UNIQUE INDEX workspace_requests_open_idx
      ON workspace_requests (account_id, coalesce(source_id, ''))
      WHERE state IN ('waiting', 'approved', 'moving')
    `.execute(db);
    await db.schema
      .createIndex('workspace_requests_account_idx')
      .on('workspace_requests')
      .columns(['account_id', 'sequence'])
      .execute();
    await sql`
      CREATE INDEX workspace_requests_waiting_idx
      ON workspace_requests (sequence) WHERE state = 'waiting'
    `.execute(db);
  },
  async down(db) {
    await db.schema.dropTable('workspace_requests').execute();
  },
};
