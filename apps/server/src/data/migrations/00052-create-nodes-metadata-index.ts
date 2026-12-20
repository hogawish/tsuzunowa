import { Migration, sql } from 'kysely';

/**
 * A node's metadata is the only place that records where the node came
 * from, so the question asked of it is always the same one: which node is
 * this outside identifier. Without an index that question reads every node
 * in the workspace, and the import that needs to ask it a million times
 * cannot.
 *
 * The index covers only the metadata expression and contains entries only
 * for nodes carrying metadata. Building it still scans the existing nodes
 * table and can block writes during the migration. Attribute updates may
 * require index maintenance.
 */
export const createNodesMetadataIndex: Migration = {
  up: async (db) => {
    await sql`
      create index nodes_metadata_idx
        on public.nodes
        using gin ((attributes -> 'metadata') jsonb_path_ops)
        where attributes ? 'metadata';
    `.execute(db);
  },
  down: async (db) => {
    await sql`drop index if exists public.nodes_metadata_idx;`.execute(db);
  },
};
