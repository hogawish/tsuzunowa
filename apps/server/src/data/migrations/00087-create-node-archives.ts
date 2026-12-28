import { sql, type Migration } from 'kysely';

/** What was taken out of everyone's sync, by the top of each branch. */
export const createNodeArchives: Migration = {
  async up(db) {
    // All of it is still here after a rollback. See below.
    await sql`CREATE SEQUENCE IF NOT EXISTS node_archives_revision_sequence`.execute(
      db
    );
    await sql`CREATE TABLE IF NOT EXISTS node_archives (
      node_id varchar(30) PRIMARY KEY,
      workspace_id varchar(30) NOT NULL,
      revision bigint NOT NULL
        DEFAULT nextval('node_archives_revision_sequence'),
      -- Null once it has been restored. The row stays, to tell devices so.
      archived_at timestamptz,
      archived_by varchar(30) NOT NULL
    )`.execute(db);
    await sql`CREATE INDEX IF NOT EXISTS node_archives_workspace_revision_idx
      ON node_archives (workspace_id, revision)`.execute(db);
  },
  async down(db) {
    // Devices skip what is in an archive. Without this table nothing would
    // send it to them any more.
    const archived = await sql<{ node_id: string }>`
      SELECT node_archives.node_id FROM node_archives
      JOIN nodes ON nodes.id = node_archives.node_id
      WHERE node_archives.archived_at IS NOT NULL`.execute(db);
    if (archived.rows.length > 0)
      throw new Error(
        `Restore everything that is archived before rolling back (${archived.rows.length} left).`
      );
    // The table and the sequence stay, and the version before this ignores
    // them. Devices remember the last revision they read. If the numbers began
    // again they would skip what is archived next, and one that was away would
    // never learn what was restored.
  },
};
