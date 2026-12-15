import { sql, type Migration } from 'kysely';

export const createUsageHistory: Migration = {
  async up(db) {
    // Empty scope keys denote the parent total. Retain history after deletion
    // without a foreign key to the live workspace or node.
    await sql`
      CREATE TABLE usage_traffic (
        minutes smallint NOT NULL CHECK (minutes IN (1, 5, 60, 1440)),
        bucket timestamptz NOT NULL,
        workspace_id varchar(30) NOT NULL,
        space_id varchar(30) NOT NULL,
        rx_bytes bigint NOT NULL,
        tx_bytes bigint NOT NULL,
        PRIMARY KEY (minutes, bucket, workspace_id, space_id),
        CHECK (space_id = '' OR workspace_id <> '')
      )
    `.execute(db);
    await sql`
      CREATE TABLE usage_capacity (
        minutes smallint NOT NULL CHECK (minutes IN (60, 1440)),
        bucket timestamptz NOT NULL,
        workspace_id varchar(30) NOT NULL,
        space_id varchar(30) NOT NULL,
        sampled_at timestamptz NOT NULL,
        nodes bigint NOT NULL, records bigint NOT NULL,
        node_bytes bigint NOT NULL, document_bytes bigint NOT NULL,
        files bigint NOT NULL, file_bytes bigint NOT NULL, history_bytes bigint NOT NULL,
        PRIMARY KEY (minutes, bucket, workspace_id, space_id),
        CHECK (space_id = '' OR workspace_id <> '')
      )
    `.execute(db);
  },
  async down(db) {
    await db.schema.dropTable('usage_capacity').execute();
    await db.schema.dropTable('usage_traffic').execute();
  },
};
