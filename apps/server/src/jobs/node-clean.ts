import { getIdType, IdType, type NodeAttributes } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { JobHandler } from '@colanode/server/jobs';
import { anyOf, collectDeletion } from '@colanode/server/lib/deleted-nodes';
import { updateDocument } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import { createLogger } from '@colanode/server/lib/logger';
import {
  fetchNode,
  fetchNodeUpdates,
  waitForSpaceMoves,
} from '@colanode/server/lib/nodes';
import { cleanUpload } from '@colanode/server/lib/storage/upload-cleanup';

const BATCH_SIZE = 100;
const logger = createLogger('server:job:clean-node-data');

export type NodeCleanInput = {
  type: 'node.clean';
  nodeId: string;
  /** Left out when it is not known. What is left of the node tells it then. */
  parentId?: string | null;
  workspaceId: string;
  userId: string;
};

declare module '@colanode/server/jobs' {
  interface JobMap {
    'node.clean': {
      input: NodeCleanInput;
    };
  }
}

/**
 * Removes what a deleted node leaves behind. This can stop at any point and be
 * run again: the updates of a node go last, so as long as something is left to
 * do for a node, they are there for the scan to find.
 */
export const nodeCleanHandler: JobHandler<NodeCleanInput> = async (input) => {
  logger.debug(`Cleaning node data for ${input.nodeId}`);

  if (await fetchNode(input.nodeId)) {
    logger.warn(`Node ${input.nodeId} is still there and is not cleaned`);
    return;
  }

  const kept = await database
    .selectFrom('deleted_nodes')
    .innerJoin(
      'node_deletions',
      'node_deletions.node_id',
      'deleted_nodes.deletion_id'
    )
    .select(['node_deletions.node_id', 'node_deletions.purging_at'])
    .where('deleted_nodes.id', '=', input.nodeId)
    .executeTakeFirst();
  if (kept) {
    await collectDeletion(kept.node_id);
    if (kept.purging_at) await purgeDeletion(kept.node_id);
    return;
  }

  const isOutOfBody = await cleanNodeFromDocument(input);

  let isComplete = true;
  let nodeIds = await deleteDescendants(input);
  while (nodeIds) {
    if (nodeIds.length > 0 && (await cleanNodes(nodeIds)).size > 0)
      isComplete = false;
    nodeIds = await deleteDescendants(input);
  }

  if ((await cleanNodes([input.nodeId], isOutOfBody)).size > 0)
    isComplete = false;
  if (!isComplete)
    throw new Error(`The cleanup of node ${input.nodeId} is not finished.`);
};

/**
 * Deletes what was in the trash forever. The rows there go last, so that it
 * can stop at any point and be run again.
 */
const purgeDeletion = async (deletionId: string) => {
  let isComplete = true;
  for (let after = ''; ; ) {
    const nodes = await database
      .selectFrom('deleted_nodes')
      .select('id')
      .where('deletion_id', '=', deletionId)
      .where('id', '>', after)
      .orderBy('id')
      .limit(BATCH_SIZE)
      .execute();
    if (nodes.length === 0) break;
    after = nodes.at(-1)!.id;
    const left = await cleanNodes(nodes.map(({ id }) => id));
    if (left.size > 0) isComplete = false;
    await database
      .deleteFrom('deleted_nodes')
      .where(
        'id',
        '=',
        anyOf(nodes.map(({ id }) => id).filter((id) => !left.has(id)))
      )
      .execute();
  }
  if (!isComplete)
    throw new Error(`The cleanup of node ${deletionId} is not finished.`);
  await database
    .deleteFrom('node_deletions')
    .where('node_id', '=', deletionId)
    .execute();
};

/**
 * Deletes some of the nodes below a deleted one, the deepest of them first.
 * Null means there were none. An empty list means that another cleanup, which
 * ran at the same time, deleted them.
 */
const deleteDescendants = async (
  input: NodeCleanInput
): Promise<string[] | null> => {
  const nodes = await database.transaction().execute(async (trx) => {
    const children = trx
      .selectFrom('nodes')
      .where('workspace_id', '=', input.workspaceId)
      .where('parent_id', '=', input.nodeId);
    const child = await children
      .select('root_id')
      .orderBy('id')
      .limit(1)
      .executeTakeFirst();
    if (!child) return null;
    await waitForSpaceMoves(trx, child.root_id);

    const top = await children
      .select('id')
      .where('root_id', '=', child.root_id)
      .orderBy('id')
      .limit(BATCH_SIZE)
      .execute();
    if (top.length === 0) return [];
    const nodes = await trx
      .selectFrom('nodes')
      .innerJoin('node_paths', 'node_paths.descendant_id', 'nodes.id')
      .select([
        'nodes.id',
        'nodes.root_id',
        'nodes.workspace_id',
        'nodes.revision',
      ])
      .where(
        'node_paths.ancestor_id',
        'in',
        top.map(({ id }) => id)
      )
      .orderBy('node_paths.level', 'desc')
      .orderBy('nodes.id')
      .limit(BATCH_SIZE)
      .forUpdate('nodes')
      .execute();
    // Were the children still there, going on would never come to an end.
    if (nodes.length === 0) {
      const left = await children
        .select('id')
        .where(
          'id',
          'in',
          top.map(({ id }) => id)
        )
        .execute();
      if (left.length > 0)
        throw new Error(`Could not delete the children of ${input.nodeId}.`);
      return [];
    }

    await trx
      .insertInto('node_tombstones')
      .values(
        nodes.map((node) => ({
          id: node.id,
          root_id: node.root_id,
          workspace_id: node.workspace_id,
          node_revision: node.revision,
          deleted_at: new Date(),
          deleted_by: input.userId,
        }))
      )
      .onConflict((b) => b.columns(['id', 'root_id']).doNothing())
      .execute();
    await trx
      .deleteFrom('nodes')
      .where(
        'id',
        'in',
        nodes.map(({ id }) => id)
      )
      .execute();
    return nodes;
  });

  if (!nodes) return null;
  for (const node of nodes) {
    eventBus.publish({
      type: 'node.deleted',
      nodeId: node.id,
      rootId: node.root_id,
      workspaceId: node.workspace_id,
    });
  }
  return nodes.map(({ id }) => id);
};

/** Returns the nodes of which something is left. */
const cleanNodes = async (
  nodeIds: string[],
  isOutOfBody = true
): Promise<Set<string>> => {
  const withFiles = await cleanNodeFiles(nodeIds);
  await cleanNodeRelations(nodeIds);

  const finished = isOutOfBody
    ? nodeIds.filter((id) => !withFiles.has(id))
    : [];
  if (finished.length > 0)
    await database
      .deleteFrom('node_updates')
      .where('node_id', 'in', finished)
      .execute();
  return new Set(nodeIds.filter((id) => !finished.includes(id)));
};

const cleanNodeRelations = async (nodeIds: string[]) => {
  await database
    .deleteFrom('node_reactions')
    .where('node_id', 'in', nodeIds)
    .execute();

  await database
    .deleteFrom('node_interactions')
    .where('node_id', 'in', nodeIds)
    .execute();

  await database
    .deleteFrom('node_embeddings')
    .where('node_id', 'in', nodeIds)
    .execute();

  await database
    .deleteFrom('collaborations')
    .where('node_id', 'in', nodeIds)
    .execute();

  await database.deleteFrom('documents').where('id', 'in', nodeIds).execute();

  await database
    .deleteFrom('document_embeddings')
    .where('document_id', 'in', nodeIds)
    .execute();

  await database
    .deleteFrom('document_updates')
    .where('document_id', 'in', nodeIds)
    .execute();
};

/** Returns the nodes whose file could not be removed yet. */
const cleanNodeFiles = async (nodeIds: string[]): Promise<Set<string>> => {
  const uploads = await database
    .selectFrom('uploads')
    .selectAll()
    .where('file_id', 'in', nodeIds)
    .execute();

  const left = new Set<string>();
  for (const upload of uploads) {
    try {
      await cleanUpload(upload);
    } catch (error) {
      logger.warn(error, 'Could not remove the file of a deleted node');
      left.add(upload.file_id);
    }
  }
  return left;
};

const readLastParentId = async (nodeId: string): Promise<string | null> => {
  const updates = await fetchNodeUpdates(nodeId);
  if (updates.length === 0) return null;
  const ydoc = new YDoc();
  for (const { data } of updates) ydoc.applyUpdate(data);
  const attributes = ydoc.getObject<Partial<NodeAttributes>>();
  return ('parentId' in attributes && attributes.parentId) || null;
};

/** Returns whether the body of the parent no longer shows the node. */
const cleanNodeFromDocument = async (
  input: NodeCleanInput
): Promise<boolean> => {
  const parentId =
    input.parentId === undefined
      ? await readLastParentId(input.nodeId)
      : input.parentId;
  if (!parentId) return true;

  const parentIdType = getIdType(parentId);
  if (parentIdType !== IdType.Page && parentIdType !== IdType.Record)
    return true;

  let isShown = false;
  const revision = await updateDocument({
    documentId: parentId,
    userId: input.userId,
    workspaceId: input.workspaceId,
    updater: (content) => {
      isShown = !!content.blocks?.[input.nodeId];
      if (isShown) delete content.blocks[input.nodeId];
      return content;
    },
  });
  return !isShown || revision !== null;
};
