import { sql, type Migration } from 'kysely';

export const pageShareFolderScope: Migration = {
  async up(db) {
    for (const table of ['page_shares', 'workspace_group_grants'] as const)
      await db.schema
        .alterTable(table)
        .addColumn('include_folder_descendants', 'boolean', (column) =>
          column.notNull().defaultTo(false)
        )
        .execute();
    await sql`CREATE TABLE page_share_scope_previews (
      token_hash varchar(64) PRIMARY KEY,
      workspace_id varchar(30) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      actor_id varchar(30) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      page_id varchar(30) NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      subject_type varchar(8) NOT NULL, subject_id varchar(30) NOT NULL,
      snapshot_hash varchar(64) NOT NULL, expires_at timestamptz NOT NULL
    )`.execute(db);
    await db.schema
      .createIndex('page_share_scope_preview_expiry')
      .on('page_share_scope_previews')
      .column('expires_at')
      .execute();
  },
  async down(db) {
    await db.schema.dropTable('page_share_scope_previews').execute();
    for (const table of ['page_shares', 'workspace_group_grants'] as const)
      await db.schema
        .alterTable(table)
        .dropColumn('include_folder_descendants')
        .execute();
  },
};
