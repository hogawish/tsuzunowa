import { sql } from 'kysely';

import { database } from '@colanode/server/data/database';
import { JobHandler } from '@colanode/server/jobs';
import { nodeCleanHandler } from '@colanode/server/jobs/node-clean';
import { runAsActor } from '@colanode/server/lib/change-actor';
import { config } from '@colanode/server/lib/config';
import { createLogger } from '@colanode/server/lib/logger';

const BATCH_SIZE = 500;
const logger = createLogger('server:job:node-clean-scan');

export type NodeCleanScanInput = {
  type: 'node.clean.scan';
};

declare module '@colanode/server/jobs' {
  interface JobMap {
    'node.clean.scan': {
      input: NodeCleanScanInput;
    };
  }
}

type UnfinishedNode = {
  id: string;
  workspace_id: string;
  deleted_by: string;
};

/**
 * Finishes the cleanup of deleted nodes, wherever it was not started or did
 * not get to its end. Only what a tombstone says was deleted is touched. A
 * node that moved to another Space leaves one too, but is still there.
 */
export const nodeCleanScanHandler: JobHandler<
  NodeCleanScanInput
> = async () => {
  await expireDeletions();
  await cleanEach(await fetchUnfinishedDeletions());

  let after = '';
  let nodes: UnfinishedNode[];
  do {
    nodes = await fetchUnfinishedNodes(after);
    await cleanEach(nodes);
    after = nodes.at(-1)?.id ?? after;
  } while (nodes.length === BATCH_SIZE);

  const unexplained = await countUnexplainedNodes();
  if (unexplained > 0)
    logger.warn(
      { count: unexplained },
      'Some nodes have lost their parent without a deletion. They are kept.'
    );
};

const cleanEach = async (nodes: UnfinishedNode[]) => {
  for (const node of nodes) {
    try {
      await runAsActor(
        { type: 'server', source: 'node.clean', userId: node.deleted_by },
        () =>
          nodeCleanHandler({
            type: 'node.clean',
            nodeId: node.id,
            workspaceId: node.workspace_id,
            userId: node.deleted_by,
          })
      );
    } catch (error) {
      logger.warn(error, `Could not finish the cleanup of node ${node.id}`);
    }
  }
};

/** From here on they cannot be restored. A restore that began first wins. */
const expireDeletions = () =>
  sql`
    UPDATE node_deletions SET purging_at = now()
    WHERE restored_at IS NULL AND purging_at IS NULL
      AND deleted_at <= now() - make_interval(days => ${config.trash.days})
  `.execute(database);

/**
 * What is to be deleted forever, and what is not all in the trash yet. A node
 * can also have been created below a deleted one just as that went.
 */
const fetchUnfinishedDeletions = async (): Promise<UnfinishedNode[]> => {
  const { rows } = await sql<UnfinishedNode>`
    SELECT node_id AS id, workspace_id, deleted_by FROM node_deletions
    WHERE restored_at IS NULL AND (
      purging_at IS NOT NULL OR collected_at IS NULL OR node_id IN (
        SELECT held.deletion_id FROM deleted_nodes held
        JOIN nodes child ON child.parent_id = held.id
      )
    )
    ORDER BY deleted_at
  `.execute(database);
  return rows;
};

const fetchUnfinishedNodes = async (
  after: string
): Promise<UnfinishedNode[]> => {
  const { rows } = await sql<UnfinishedNode>`
    SELECT DISTINCT ON (t.id) t.id, t.workspace_id, t.deleted_by
    FROM node_tombstones t
    WHERE t.id > ${after}
      AND NOT EXISTS (SELECT 1 FROM nodes WHERE nodes.id = t.id)
      -- Those in the trash can still be restored.
      AND NOT EXISTS (SELECT 1 FROM deleted_nodes WHERE id = t.id)
      AND (
        EXISTS (SELECT 1 FROM node_updates u WHERE u.node_id = t.id
          AND u.workspace_id = t.workspace_id)
        OR EXISTS (SELECT 1 FROM nodes child
          WHERE child.workspace_id = t.workspace_id AND child.parent_id = t.id)
        OR EXISTS (SELECT 1 FROM documents d WHERE d.id = t.id
          AND d.workspace_id = t.workspace_id)
        OR EXISTS (SELECT 1 FROM document_updates d WHERE d.document_id = t.id
          AND d.workspace_id = t.workspace_id)
        OR EXISTS (SELECT 1 FROM uploads WHERE uploads.file_id = t.id
          AND uploads.workspace_id = t.workspace_id)
      )
    ORDER BY t.id, t.revision DESC
    LIMIT ${BATCH_SIZE}
  `.execute(database);
  return rows;
};

const countUnexplainedNodes = async (): Promise<number> => {
  const { rows } = await sql<{ count: string }>`
    SELECT count(*) AS count FROM nodes child
    WHERE child.parent_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM nodes WHERE nodes.id = child.parent_id)
      AND NOT EXISTS (SELECT 1 FROM node_tombstones t
        WHERE t.id = child.parent_id AND t.workspace_id = child.workspace_id)
  `.execute(database);
  return Number(rows[0]?.count ?? 0);
};
