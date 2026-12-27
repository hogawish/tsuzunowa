import { sql, type Migration } from 'kysely';

/** What was taken out of everyone's sync, by the top of each branch. */
export const createNodeArchives: Migration = {
  async up(db) {
    await sql`CREATE SEQUENCE node_archives_revision_sequence`.execute(db);
    await sql`CREATE TABLE node_archives (
      node_id varchar(30) PRIMARY KEY,
      workspace_id varchar(30) NOT NULL,
      revision bigint NOT NULL
        DEFAULT nextval('node_archives_revision_sequence'),
      -- Null once it has been restored. The row stays, to tell devices so.
      archived_at timestamptz,
      archived_by varchar(30) NOT NULL
    )`.execute(db);
    await sql`CREATE INDEX node_archives_workspace_revision_idx
      ON node_archives (workspace_id, revision)`.execute(db);
  },
  async down(db) {
    await db.schema.dropTable('node_archives').execute();
    await sql`DROP SEQUENCE node_archives_revision_sequence`.execute(db);
  },
};
