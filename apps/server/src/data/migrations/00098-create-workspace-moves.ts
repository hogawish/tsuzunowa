import type { Migration } from 'kysely';

/**
 * Workspaces that are moved in from a device, one row each. Until `opened_at`
 * is set, only the one who moves it has access. A move that was given up leaves
 * nothing here.
 */
export const createWorkspaceMoves: Migration = {
  async up(db) {
    await db.schema
      .createTable('workspace_moves')
      .addColumn('workspace_id', 'varchar(30)', (column) =>
        column.primaryKey().references('workspaces.id').onDelete('cascade')
      )
      .addColumn('account_id', 'varchar(30)', (column) => column.notNull())
      // The number the device gave it. It is never used for a second move.
      .addColumn('move_id', 'text', (column) => column.notNull())
      .addColumn('source_id', 'text', (column) => column.notNull())
      // Null where nobody had to approve it, and then nothing limits it.
      .addColumn('request_id', 'varchar(36)')
      .addColumn('allowed_items', 'bigint')
      .addColumn('allowed_bytes', 'bigint')
      .addColumn('started_at', 'timestamptz', (column) => column.notNull())
      .addColumn('opened_at', 'timestamptz')
      .addUniqueConstraint('workspace_moves_move_key', [
        'account_id',
        'move_id',
      ])
      .execute();
  },
  async down(db) {
    await db.schema.dropTable('workspace_moves').execute();
  },
};
