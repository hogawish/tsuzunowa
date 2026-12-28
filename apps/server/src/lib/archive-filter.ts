import { sql, type RawBuilder } from 'kysely';

/** Whether a node is inside something archived, or is archived itself. */
export const isArchived = (nodeId: RawBuilder<unknown>) => sql<boolean>`exists (
  select 1 from node_paths archive_path
  join node_archives archive on archive.node_id = archive_path.ancestor_id
  where archive_path.descendant_id = ${nodeId}
    and archive.archived_at is not null
)`;

/**
 * Whether a node is inside something archived. What was archived itself still
 * syncs, so that every device can name it.
 */
export const isInsideArchive = (
  nodeId: RawBuilder<unknown>
) => sql<boolean>`exists (
  select 1 from node_paths archive_path
  join node_archives archive on archive.node_id = archive_path.ancestor_id
  where archive_path.descendant_id = ${nodeId}
    and archive_path.ancestor_id <> archive_path.descendant_id
    and archive.archived_at is not null
)`;
