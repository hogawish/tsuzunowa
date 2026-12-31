import { sql, type Migration } from 'kysely';

/**
 * What was deleted and can still be restored. The nodes leave `nodes`, so that
 * nothing finds them, and wait here. Their bodies, updates, history and files
 * stay where they are.
 */
export const createDeletedNodes: Migration = {
  async up(db) {
    // One row for each deletion, by the node that was deleted. All that was
    // inside it belongs to the same deletion.
    await sql`CREATE TABLE node_deletions (
      node_id varchar(30) PRIMARY KEY,
      workspace_id varchar(30) NOT NULL,
      root_id varchar(30) NOT NULL,
      parent_id varchar(30),
      -- From the Space down to the parent.
      ancestor_ids varchar(30)[] NOT NULL,
      deleted_at timestamptz NOT NULL DEFAULT now(),
      deleted_by varchar(30) NOT NULL,
      -- The block that showed it in the body of its parent.
      block jsonb,
      -- Null while some of what was inside may still be in nodes.
      collected_at timestamptz,
      -- Set once it is being deleted forever. There is no way back then.
      purging_at timestamptz,
      restored_at timestamptz,
      restored_by varchar(30)
    )`.execute(db);
    await sql`CREATE INDEX node_deletions_workspace_idx
      ON node_deletions (workspace_id, deleted_at)
      WHERE restored_at IS NULL`.execute(db);
    await sql`CREATE TABLE deleted_nodes (
      id varchar(30) PRIMARY KEY,
      deletion_id varchar(30) NOT NULL
        REFERENCES node_deletions (node_id),
      workspace_id varchar(30) NOT NULL,
      root_id varchar(30) NOT NULL,
      revision bigint NOT NULL,
      attributes jsonb NOT NULL,
      created_at timestamptz NOT NULL,
      created_by varchar(30) NOT NULL,
      updated_at timestamptz,
      updated_by varchar(30),
      parent_id varchar(30)
        GENERATED ALWAYS AS (attributes->>'parentId') STORED,
      -- The rows of these tables that end with their node.
      page_shares jsonb,
      group_grants jsonb,
      content_reviews jsonb,
      download_limit jsonb
    )`.execute(db);
    await sql`CREATE INDEX deleted_nodes_deletion_idx
      ON deleted_nodes (deletion_id, parent_id)`.execute(db);
  },
  async down(db) {
    // The version before this deletes what it finds without a node.
    const kept = await sql<{ node_id: string }>`
      SELECT node_id FROM node_deletions WHERE restored_at IS NULL
    `.execute(db);
    if (kept.rows.length > 0)
      throw new Error(
        `Restore or delete forever everything in the trash before rolling back (${kept.rows.length} left).`
      );
    await sql`DROP TABLE deleted_nodes`.execute(db);
    await sql`DROP TABLE node_deletions`.execute(db);
  },
};
