import { Migration, sql } from 'kysely';

/**
 * A node's metadata is the only place that records where the node came
 * from, so the question asked of it is always the same one: which node is
 * this outside identifier. Without an index that question reads every node
 * in the workspace, and the import that needs to ask it a million times
 * cannot.
 *
 * The index covers the metadata alone rather than the whole attributes
 * column, so ordinary edits to a node's name or fields do not touch it, and
 * it holds only the nodes that carry metadata at all. On a workspace where
 * nothing sets any, it stays empty.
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
