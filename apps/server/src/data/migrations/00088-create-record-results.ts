import { type Migration, sql } from 'kysely';

export const createRecordResults: Migration = {
  up: async (db) => {
    // Devices remember the last revision they were sent, and get only higher
    // ones. So the sequence outlives a rollback, and goes on where it was.
    await sql`CREATE SEQUENCE IF NOT EXISTS
      record_results_revision_sequence`.execute(db);
    // What the calculated fields of a row show, by field. Kept out of the row,
    // whose history holds only what people did.
    await sql`CREATE TABLE record_results (
      record_id varchar(30) PRIMARY KEY,
      root_id varchar(30) NOT NULL,
      workspace_id varchar(30) NOT NULL,
      data jsonb NOT NULL,
      revision bigint NOT NULL DEFAULT nextval('record_results_revision_sequence')
    )`.execute(db);
    await sql`CREATE INDEX record_results_root_id_revision_idx
      ON record_results (root_id, revision)`.execute(db);
    // How far the changes of a space have been worked into its results. The
    // changes themselves are the queue, so none is lost when a server stops.
    await sql`CREATE TABLE result_progress (
      root_id varchar(30) PRIMARY KEY,
      workspace_id varchar(30) NOT NULL,
      node_revision bigint NOT NULL,
      tombstone_revision bigint NOT NULL,
      definitions jsonb NOT NULL,
      revision bigint NOT NULL DEFAULT nextval('record_results_revision_sequence')
    )`.execute(db);
    await sql`CREATE INDEX nodes_with_rollups_idx ON nodes (root_id)
      WHERE type = 'database' AND jsonb_path_exists(
        attributes, '$.fields.*.relationFieldId')`.execute(db);
  },
  down: async (db) => {
    await sql`DROP INDEX nodes_with_rollups_idx`.execute(db);
    await sql`DROP TABLE result_progress`.execute(db);
    await sql`DROP TABLE record_results`.execute(db);
  },
};
