import { sql, type Transaction } from 'kysely';

import type { DatabaseSchema } from '@colanode/server/data/schema';
import { PRIMARY_STORAGE_ID } from '@colanode/server/lib/config/storage';

export type CapacityRow = {
  workspaceId: string;
  spaceId: string;
  nodes: string;
  records: string;
  nodeBytes: string;
  documentBytes: string;
  files: string;
  fileBytes: string;
  /** The part of `fileBytes` that is in an external storage. */
  movedFileBytes: string;
  historyBytes: string;
};

export const readCapacity = async (
  db: Transaction<DatabaseSchema>
): Promise<CapacityRow[]> => {
  // Aggregate each payload source before rolling up across scopes. A row whose
  // owner is missing still consumes workspace/server capacity until cleanup.
  // pg_column_size reads the stored length from the row itself. Measuring the
  // text form instead would fetch and expand every body on each sample.
  const result = await sql<CapacityRow>`/* usage */
    WITH payloads (
      workspace_id, root_id, nodes, records, node_bytes, document_bytes,
      files, file_bytes, history_bytes, moved_file_bytes
    ) AS (
      SELECT workspace_id, root_id, count(*),
        count(*) FILTER (WHERE type = 'record'),
        sum(pg_column_size(attributes)::bigint), 0, 0, 0, 0, 0
      FROM nodes
      GROUP BY workspace_id, root_id

      UNION ALL

      SELECT d.workspace_id, n.root_id, 0, 0, 0,
        sum(pg_column_size(d.content)::bigint), 0, 0, 0, 0
      FROM documents d
      LEFT JOIN nodes n ON n.id = d.id AND n.workspace_id = d.workspace_id
      GROUP BY d.workspace_id, n.root_id

      UNION ALL

      SELECT u.workspace_id, n.root_id, 0, 0, 0, 0, count(*), sum(u.size), 0,
        sum(u.size) FILTER (WHERE u.storage_id <> ${PRIMARY_STORAGE_ID})
      FROM uploads u
      LEFT JOIN nodes n ON n.id = u.file_id AND n.workspace_id = u.workspace_id
      WHERE u.uploaded_at IS NOT NULL
      GROUP BY u.workspace_id, n.root_id

      UNION ALL

      SELECT u.workspace_id, n.root_id, 0, 0, 0, 0, 0, 0,
        sum(pg_column_size(u.data)::bigint + coalesce(pg_column_size(u.merged_updates), 0)), 0
      FROM node_updates u
      LEFT JOIN nodes n ON n.id = u.node_id AND n.workspace_id = u.workspace_id
      GROUP BY u.workspace_id, n.root_id

      UNION ALL

      SELECT u.workspace_id, n.root_id, 0, 0, 0, 0, 0, 0,
        sum(pg_column_size(u.data)::bigint + coalesce(pg_column_size(u.merged_updates), 0)), 0
      FROM document_updates u
      LEFT JOIN nodes n ON n.id = u.document_id AND n.workspace_id = u.workspace_id
      GROUP BY u.workspace_id, n.root_id

      UNION ALL

      SELECT id, NULL, 0, 0, 0, 0, 0, 0, 0, 0 FROM workspaces
    )
    SELECT
      coalesce(p.workspace_id, '') AS "workspaceId",
      coalesce(s.id, '') AS "spaceId",
      coalesce(sum(p.nodes), 0)::text AS "nodes",
      coalesce(sum(p.records), 0)::text AS "records",
      coalesce(sum(p.node_bytes), 0)::text AS "nodeBytes",
      coalesce(sum(p.document_bytes), 0)::text AS "documentBytes",
      coalesce(sum(p.files), 0)::text AS "files",
      coalesce(sum(p.file_bytes), 0)::text AS "fileBytes",
      coalesce(sum(p.history_bytes), 0)::text AS "historyBytes",
      coalesce(sum(p.moved_file_bytes), 0)::text AS "movedFileBytes"
    FROM payloads p
    LEFT JOIN nodes s ON s.id = p.root_id AND s.workspace_id = p.workspace_id
      AND s.type = 'space' AND s.id = s.root_id
    GROUP BY GROUPING SETS ((p.workspace_id, s.id), (p.workspace_id), ())
    HAVING GROUPING(s.id) = 1 OR s.id IS NOT NULL
  `.execute(db);

  return result.rows;
};
