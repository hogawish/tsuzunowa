import { sql, type Kysely, type Transaction } from 'kysely';
import { cloneDeep } from 'lodash-es';

import {
  CanCreateNodeContext,
  CanDeleteNodeContext,
  CanUpdateAttributesContext,
  CreateNodeMutationData,
  DeleteNodeMutationData,
  extractNodeCollaborators,
  generateId,
  getNodeModel,
  IdType,
  Node,
  NodeAttributes,
  MutationStatus,
  UpdateNodeMutationData,
  NodeCatchUpRequest,
  NodeCatchUpUpdate,
  nodeCatchUpUpdateLimit,
  nodeCatchUpByteLimit,
} from '@colanode/core';
import { decodeState, encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import {
  CreateCollaboration,
  type DatabaseSchema,
  SelectCollaboration,
  SelectNode,
  SelectNodeUpdate,
} from '@colanode/server/data/schema';
import {
  canReadChatNode,
  chatPolicyAllowsNode,
} from '@colanode/server/lib/chat-policy';
import {
  applyCollaboratorUpdates,
  checkCollaboratorChanges,
} from '@colanode/server/lib/collaborations';
import { config } from '@colanode/server/lib/config';
import { canCreateSpace } from '@colanode/server/lib/creation-policy';
import { eventBus } from '@colanode/server/lib/event-bus';
import { canSyncRoot } from '@colanode/server/lib/groups';
import { createLogger } from '@colanode/server/lib/logger';
import { storage } from '@colanode/server/lib/storage';
import { jobService } from '@colanode/server/services/job-service';
import { WorkspaceContext } from '@colanode/server/types/api';
import {
  ConcurrentUpdateResult,
  CreateNodeInput,
  UpdateNodeInput,
} from '@colanode/server/types/nodes';

const logger = createLogger('server:lib:nodes');

const UPDATE_RETRIES_LIMIT = 10;

const canWriteNodeAttributes = async (
  workspaceId: string,
  attributes: NodeAttributes
): Promise<boolean> => {
  if (config.chat.enabled) return true;
  if (attributes.type === 'chat' || attributes.type === 'channel') return false;
  if (!('parentId' in attributes) || !attributes.parentId) return true;
  return canReadChatNode(workspaceId, attributes.parentId);
};

export const mapNode = (node: SelectNode): Node => {
  const attributes = node.attributes as NodeAttributes;
  return {
    id: node.id,
    rootId: node.root_id,
    parentId: node.parent_id,
    createdAt: node.created_at.toISOString(),
    createdBy: node.created_by,
    updatedAt: node.updated_at?.toISOString() ?? null,
    updatedBy: node.updated_by ?? null,
    ...attributes,
  };
};

export const fetchNode = async (nodeId: string): Promise<SelectNode | null> => {
  const result = await database
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', nodeId)
    .executeTakeFirst();

  return result ?? null;
};

export const fetchNodeUpdates = async (
  nodeId: string,
  db = database
): Promise<SelectNodeUpdate[]> => {
  const result = await db
    .selectFrom('node_updates')
    .selectAll()
    .where('node_id', '=', nodeId)
    .orderBy('id', 'desc')
    .execute();

  return result;
};

export const fetchNodeTree = async (
  nodeId: string,
  connection: Kysely<DatabaseSchema> = database
): Promise<SelectNode[]> => {
  const result = await connection
    .selectFrom('nodes')
    .selectAll()
    .innerJoin('node_paths', 'nodes.id', 'node_paths.ancestor_id')
    .where('node_paths.descendant_id', '=', nodeId)
    .orderBy('node_paths.level', 'desc')
    .execute();

  return result;
};

export const fetchNodeDescendants = async (
  nodeId: string
): Promise<string[]> => {
  const result = await database
    .selectFrom('node_paths')
    .select('descendant_id')
    .where('ancestor_id', '=', nodeId)
    .orderBy('level', 'asc')
    .execute();

  return result.map((row) => row.descendant_id);
};

export const createNode = async (input: CreateNodeInput): Promise<boolean> => {
  if (!(await canWriteNodeAttributes(input.workspaceId, input.attributes))) {
    return false;
  }
  const model = getNodeModel(input.attributes.type);
  const ydoc = new YDoc();
  const update = ydoc.update(model.attributesSchema, input.attributes);

  if (!update) {
    return false;
  }

  const attributes = ydoc.getObject<NodeAttributes>();
  const attributesJson = JSON.stringify(attributes);
  const state = ydoc.getState();
  const date = new Date();
  const updateId = generateId(IdType.Update);

  const collaborationsToCreate: CreateCollaboration[] = Object.entries(
    extractNodeCollaborators(attributes)
  ).map(([userId, role]) => ({
    collaborator_id: userId,
    node_id: input.nodeId,
    workspace_id: input.workspaceId,
    role,
    created_at: new Date(),
    created_by: input.userId,
  }));

  try {
    const { createdCollaborations } = await database
      .transaction()
      .execute(async (trx) => {
        const createdNodeUpdate = await trx
          .insertInto('node_updates')
          .returningAll()
          .values({
            id: updateId,
            node_id: input.nodeId,
            root_id: input.rootId,
            workspace_id: input.workspaceId,
            data: state,
            created_at: date,
            created_by: input.userId,
          })
          .executeTakeFirst();

        if (!createdNodeUpdate) {
          throw new Error('Failed to create node update');
        }

        const createdNode = await trx
          .insertInto('nodes')
          .returningAll()
          .values({
            id: input.nodeId,
            root_id: input.rootId,
            workspace_id: input.workspaceId,
            attributes: attributesJson,
            created_at: date,
            created_by: input.userId,
            revision: createdNodeUpdate.revision,
          })
          .executeTakeFirst();

        if (!createdNode) {
          throw new Error('Failed to create node');
        }

        let createdCollaborations: SelectCollaboration[] = [];

        if (collaborationsToCreate.length > 0) {
          createdCollaborations = await trx
            .insertInto('collaborations')
            .returningAll()
            .values(collaborationsToCreate)
            .execute();
        }

        return { createdNode, createdCollaborations };
      });

    eventBus.publish({
      type: 'node.created',
      nodeId: input.nodeId,
      rootId: input.rootId,
      workspaceId: input.workspaceId,
    });

    for (const createdCollaboration of createdCollaborations) {
      eventBus.publish({
        type: 'collaboration.created',
        collaboratorId: createdCollaboration.collaborator_id,
        nodeId: input.nodeId,
        workspaceId: input.workspaceId,
      });
    }

    return true;
  } catch (error) {
    logger.error(error, `Failed to create node transaction`);
    return false;
  }
};

export const updateNode = async (input: UpdateNodeInput): Promise<boolean> => {
  for (let count = 0; count < UPDATE_RETRIES_LIMIT; count++) {
    const result = await tryUpdateNode(input);

    if (result.type === 'success') {
      return true;
    }

    if (result.type === 'error') {
      return false;
    }
  }

  return false;
};

export const tryUpdateNode = async (
  input: UpdateNodeInput
): Promise<ConcurrentUpdateResult<SelectNode>> => {
  const node = await fetchNode(input.nodeId);
  if (!node) {
    return { type: 'error', error: 'Node not found' };
  }

  if (!(await canReadChatNode(input.workspaceId, node.id))) {
    return { type: 'error', error: 'Chat is disabled' };
  }

  const nodeUpdates = await fetchNodeUpdates(input.nodeId);
  const ydoc = new YDoc();
  for (const nodeUpdate of nodeUpdates) {
    ydoc.applyUpdate(nodeUpdate.data);
  }

  const currentAttributes = ydoc.getObject<NodeAttributes>();
  const updatedAttributes = input.updater(cloneDeep(currentAttributes));
  if (!updatedAttributes) {
    return { type: 'error', error: 'Failed to update node' };
  }

  if (!(await canWriteNodeAttributes(input.workspaceId, updatedAttributes))) {
    return { type: 'error', error: 'Chat is disabled' };
  }

  const model = getNodeModel(node.type);
  const update = ydoc.update(model.attributesSchema, updatedAttributes);

  if (!update) {
    return { type: 'error', error: 'Failed to update node' };
  }

  const attributes = ydoc.getObject<NodeAttributes>();
  try {
    const result = await database
      .transaction()
      .execute((trx) =>
        persistNodeUpdate(trx, node, input.userId, attributes, update)
      );
    publishNodeUpdate(result);
    return { type: 'success', output: result.updatedNode };
  } catch {
    return { type: 'retry' };
  }
};

export const persistNodeUpdate = async (
  trx: Transaction<DatabaseSchema>,
  node: SelectNode,
  userId: string,
  attributes: NodeAttributes,
  update: Uint8Array
) => {
  const date = new Date();
  const revision = await trx
    .insertInto('node_updates')
    .values({
      id: generateId(IdType.Update),
      node_id: node.id,
      root_id: node.root_id,
      workspace_id: node.workspace_id,
      data: update,
      created_at: date,
      created_by: userId,
    })
    .returning('revision')
    .executeTakeFirstOrThrow();

  const updatedNode = await trx
    .updateTable('nodes')
    .set({
      attributes: JSON.stringify(attributes),
      updated_at: date,
      updated_by: userId,
      revision: revision.revision,
    })
    .where('id', '=', node.id)
    .where('revision', '=', node.revision)
    .returningAll()
    .executeTakeFirstOrThrow();

  const collaborations = await applyCollaboratorUpdates(
    trx,
    node.id,
    userId,
    node.workspace_id,
    checkCollaboratorChanges(node.attributes, attributes)
  );

  return { updatedNode, ...collaborations };
};

export const publishNodeUpdate = ({
  updatedNode,
  createdCollaborations,
  updatedCollaborations,
}: Awaited<ReturnType<typeof persistNodeUpdate>>) => {
  const nodeId = updatedNode.id;
  const workspaceId = updatedNode.workspace_id;
  eventBus.publish({
    type: 'node.updated',
    nodeId,
    rootId: updatedNode.root_id,
    workspaceId,
  });

  for (const collaboration of createdCollaborations) {
    eventBus.publish({
      type: 'collaboration.created',
      collaboratorId: collaboration.collaborator_id,
      nodeId,
      workspaceId,
    });
  }

  for (const collaboration of updatedCollaborations) {
    eventBus.publish({
      type: 'collaboration.updated',
      collaboratorId: collaboration.collaborator_id,
      nodeId,
      workspaceId,
    });
  }
};

export const createNodeFromMutation = async (
  workspace: WorkspaceContext,
  mutation: CreateNodeMutationData
): Promise<MutationStatus> => {
  const existingNode = await fetchNode(mutation.nodeId);
  if (existingNode) {
    return MutationStatus.OK;
  }

  const ydoc = new YDoc(mutation.data);
  const attributes = ydoc.getObject<NodeAttributes>();
  if (!(await canWriteNodeAttributes(workspace.id, attributes))) {
    return MutationStatus.FORBIDDEN;
  }
  const model = getNodeModel(attributes.type);

  let parentId: string | null = null;

  if (attributes.type !== 'space' && attributes.type !== 'chat') {
    parentId = attributes.parentId;
  }

  const tree = parentId ? await fetchNodeTree(parentId) : [];
  const canCreateNodeContext: CanCreateNodeContext = {
    user: {
      id: workspace.user.id,
      role: workspace.user.role,
      groupRoles: workspace.user.groupRoles,
      workspaceId: workspace.id,
      accountId: workspace.user.accountId,
    },
    tree: tree.map(mapNode),
    attributes,
  };

  if (!model.canCreate(canCreateNodeContext)) {
    return MutationStatus.FORBIDDEN;
  }

  const rootId = tree[0]?.id ?? mutation.nodeId;
  const collaborationsToCreate: CreateCollaboration[] = Object.entries(
    extractNodeCollaborators(attributes)
  ).map(([userId, role]) => ({
    collaborator_id: userId,
    node_id: mutation.nodeId,
    workspace_id: workspace.id,
    role,
    created_at: new Date(),
    created_by: workspace.user.id,
  }));

  try {
    const result = await database.transaction().execute(async (trx) => {
      if (
        attributes.type === 'space' &&
        !(await canCreateSpace(workspace, trx))
      ) {
        return null;
      }
      const createdNodeUpdate = await trx
        .insertInto('node_updates')
        .returningAll()
        .values({
          id: mutation.updateId,
          node_id: mutation.nodeId,
          root_id: rootId,
          workspace_id: workspace.id,
          data: ydoc.getState(),
          created_at: new Date(mutation.createdAt),
          created_by: workspace.user.id,
        })
        .executeTakeFirst();

      if (!createdNodeUpdate) {
        throw new Error('Failed to create node update');
      }

      const createdNode = await trx
        .insertInto('nodes')
        .returningAll()
        .values({
          id: mutation.nodeId,
          root_id: rootId,
          attributes: JSON.stringify(attributes),
          workspace_id: workspace.id,
          created_at: new Date(mutation.createdAt),
          created_by: workspace.user.id,
          revision: createdNodeUpdate.revision,
        })
        .executeTakeFirst();

      if (!createdNode) {
        throw new Error('Failed to create node');
      }

      let createdCollaborations: SelectCollaboration[] = [];

      if (collaborationsToCreate.length > 0) {
        createdCollaborations = await trx
          .insertInto('collaborations')
          .returningAll()
          .values(collaborationsToCreate)
          .execute();
      }

      return { createdCollaborations };
    });

    if (!result) return MutationStatus.FORBIDDEN;
    const { createdCollaborations } = result;

    eventBus.publish({
      type: 'node.created',
      nodeId: mutation.nodeId,
      rootId,
      workspaceId: workspace.id,
    });

    for (const createdCollaboration of createdCollaborations) {
      eventBus.publish({
        type: 'collaboration.created',
        collaboratorId: createdCollaboration.collaborator_id,
        nodeId: mutation.nodeId,
        workspaceId: workspace.id,
      });
    }

    return MutationStatus.CREATED;
  } catch (error) {
    logger.error(error, `Failed to create node transaction`);
    return MutationStatus.INTERNAL_SERVER_ERROR;
  }
};

export const updateNodeFromMutation = async (
  workspace: WorkspaceContext,
  mutation: UpdateNodeMutationData
): Promise<MutationStatus> => {
  for (let count = 0; count < UPDATE_RETRIES_LIMIT; count++) {
    const existingNodeUpdate = await database
      .selectFrom('node_updates')
      .selectAll()
      .where('id', '=', mutation.updateId)
      .executeTakeFirst();

    if (existingNodeUpdate) {
      return MutationStatus.OK;
    }

    const result = await tryUpdateNodeFromMutation(workspace, mutation);

    if (result.type === 'success') {
      return result.output;
    }

    if (result.type === 'error') {
      return MutationStatus.INTERNAL_SERVER_ERROR;
    }
  }

  return MutationStatus.INTERNAL_SERVER_ERROR;
};

const tryUpdateNodeFromMutation = async (
  workspace: WorkspaceContext,
  mutation: UpdateNodeMutationData
): Promise<ConcurrentUpdateResult<MutationStatus>> => {
  const tree = await fetchNodeTree(mutation.nodeId);
  if (tree.length === 0) {
    return { type: 'success', output: MutationStatus.NOT_FOUND };
  }

  const node = tree[tree.length - 1];
  if (!node || node.id !== mutation.nodeId) {
    return { type: 'success', output: MutationStatus.NOT_FOUND };
  }

  const nodeUpdates = await fetchNodeUpdates(mutation.nodeId);
  const ydoc = new YDoc();
  for (const nodeUpdate of nodeUpdates) {
    ydoc.applyUpdate(nodeUpdate.data);
  }

  const update = decodeState(mutation.data);
  ydoc.applyUpdate(update);

  const attributes = ydoc.getObject<NodeAttributes>();
  if (!(await canWriteNodeAttributes(workspace.id, attributes))) {
    return { type: 'success', output: MutationStatus.FORBIDDEN };
  }
  const attributesJson = JSON.stringify(attributes);

  const canUpdateNodeContext: CanUpdateAttributesContext = {
    user: {
      id: workspace.user.id,
      role: workspace.user.role,
      groupRoles: workspace.user.groupRoles,
      workspaceId: workspace.id,
      accountId: workspace.user.accountId,
    },
    tree: tree.map(mapNode),
    node: mapNode(node),
    attributes,
  };

  const model = getNodeModel(node.type);
  if (!model.canUpdateAttributes(canUpdateNodeContext)) {
    return { type: 'success', output: MutationStatus.FORBIDDEN };
  }

  const collaboratorChanges = checkCollaboratorChanges(
    node.attributes,
    attributes
  );

  try {
    const { createdCollaborations, updatedCollaborations } = await database
      .transaction()
      .execute(async (trx) => {
        const createdNodeUpdate = await trx
          .insertInto('node_updates')
          .returningAll()
          .values({
            id: mutation.updateId,
            node_id: mutation.nodeId,
            root_id: node.root_id,
            workspace_id: workspace.id,
            data: update,
            created_at: new Date(mutation.createdAt),
            created_by: workspace.user.id,
          })
          .executeTakeFirst();

        if (!createdNodeUpdate) {
          throw new Error('Failed to create node update');
        }

        const updatedNode = await trx
          .updateTable('nodes')
          .returningAll()
          .set({
            attributes: attributesJson,
            updated_at: new Date(mutation.createdAt),
            updated_by: workspace.user.id,
            revision: createdNodeUpdate.revision,
          })
          .where('id', '=', mutation.nodeId)
          .where('revision', '=', node.revision)
          .executeTakeFirst();

        if (!updatedNode) {
          throw new Error('Failed to update node');
        }

        const { createdCollaborations, updatedCollaborations } =
          await applyCollaboratorUpdates(
            trx,
            mutation.nodeId,
            workspace.user.id,
            workspace.id,
            collaboratorChanges
          );

        return {
          updatedNode,
          createdCollaborations,
          updatedCollaborations,
        };
      });

    eventBus.publish({
      type: 'node.updated',
      nodeId: mutation.nodeId,
      rootId: node.root_id,
      workspaceId: workspace.id,
    });

    for (const createdCollaboration of createdCollaborations) {
      eventBus.publish({
        type: 'collaboration.created',
        collaboratorId: createdCollaboration.collaborator_id,
        nodeId: mutation.nodeId,
        workspaceId: workspace.id,
      });
    }

    for (const updatedCollaboration of updatedCollaborations) {
      eventBus.publish({
        type: 'collaboration.updated',
        collaboratorId: updatedCollaboration.collaborator_id,
        nodeId: mutation.nodeId,
        workspaceId: workspace.id,
      });
    }

    return { type: 'success', output: MutationStatus.OK };
  } catch {
    return { type: 'retry' };
  }
};

export const deleteNodeFromMutation = async (
  workspace: WorkspaceContext,
  mutation: DeleteNodeMutationData
): Promise<MutationStatus> => {
  const tree = await fetchNodeTree(mutation.nodeId);
  if (tree.length === 0) {
    return MutationStatus.OK;
  }

  const node = tree[tree.length - 1];
  if (!node || node.id !== mutation.nodeId) {
    return MutationStatus.OK;
  }

  const model = getNodeModel(node.type);
  const canDeleteNodeContext: CanDeleteNodeContext = {
    user: {
      id: workspace.user.id,
      role: workspace.user.role,
      groupRoles: workspace.user.groupRoles,
      workspaceId: workspace.id,
      accountId: workspace.user.accountId,
    },
    tree: tree.map(mapNode),
    node: mapNode(node),
  };

  if (!model.canDelete(canDeleteNodeContext)) {
    return MutationStatus.FORBIDDEN;
  }

  const { deletedNode } = await database.transaction().execute(async (trx) => {
    const deletedNode = await trx
      .deleteFrom('nodes')
      .returningAll()
      .where('id', '=', mutation.nodeId)
      .executeTakeFirst();

    if (!deletedNode) {
      throw new Error('Failed to delete node');
    }

    const createdTombstone = await trx
      .insertInto('node_tombstones')
      .returningAll()
      .values({
        id: node.id,
        root_id: node.root_id,
        workspace_id: node.workspace_id,
        deleted_at: new Date(mutation.deletedAt),
        deleted_by: workspace.user.id,
      })
      .executeTakeFirst();

    if (!createdTombstone) {
      throw new Error('Failed to create tombstone');
    }

    return {
      deletedNode,
    };
  });

  if (deletedNode.type === 'file') {
    const upload = await database
      .selectFrom('uploads')
      .selectAll()
      .where('file_id', '=', mutation.nodeId)
      .executeTakeFirst();

    if (upload) {
      await storage.delete(upload.path);

      await database
        .deleteFrom('uploads')
        .where('file_id', '=', mutation.nodeId)
        .execute();
    }
  }

  eventBus.publish({
    type: 'node.deleted',
    nodeId: mutation.nodeId,
    rootId: node.root_id,
    workspaceId: workspace.id,
  });

  await jobService.addJob({
    type: 'node.clean',
    nodeId: mutation.nodeId,
    parentId: node.parent_id,
    workspaceId: workspace.id,
    userId: workspace.user.id,
  });

  return MutationStatus.OK;
};

/**
 * The updates a device is missing for the nodes it names. The node update
 * stream hands a space out in revision order, so a node far down that order
 * stays stale for as long as the space takes to read. A reader looking at one
 * of those nodes should not have to wait for its turn, so this hands over the
 * same rows the stream would have, for those nodes alone.
 *
 * Everything after the revision the caller already holds is returned, in
 * order, so applying them leaves the node exactly where the stream would. A
 * node the caller cannot see contributes nothing, and the gate it is held to
 * is the stream's own, so nothing can be read here that the stream would not
 * have sent.
 *
 * The answer is bounded in both the number of updates and the size they come
 * to. What is cut is the end of one revision-ordered list, which leaves every
 * node in the answer with an unbroken run from where the caller stood; the
 * rest arrives on the stream, which starts where this stopped.
 */
/**
 * What one answer may come to. The numbers are policy and live in core; the
 * read takes them as an argument so a caller can hold it to a smaller
 * allowance and see where it stops.
 */
export type NodeCatchUpLimits = {
  updates: number;
  bytes: number;
};

export const readNodeCatchUp = async (
  workspace: WorkspaceContext,
  requests: NodeCatchUpRequest[],
  limits: NodeCatchUpLimits = {
    updates: nodeCatchUpUpdateLimit,
    bytes: nodeCatchUpByteLimit,
  }
): Promise<NodeCatchUpUpdate[]> => {
  const after = new Map<string, bigint>();
  for (const request of requests) {
    let revision: bigint;
    try {
      revision = BigInt(request.after);
    } catch {
      revision = 0n;
    }

    const existing = after.get(request.id);
    if (existing === undefined || revision < existing) {
      after.set(request.id, revision);
    }
  }

  if (after.size === 0) {
    return [];
  }

  const ids = [...after.keys()];
  const nodes = await database
    .selectFrom('nodes')
    .select(['id', 'root_id'])
    .where('id', 'in', ids)
    .where('workspace_id', '=', workspace.id)
    .execute();

  if (nodes.length === 0) {
    return [];
  }

  // The gate the sync stream itself puts on a root, rather than a reading of
  // the collaborations table of this route's own: an active user of an active
  // workspace whose role has not been taken away, reaching the space in their
  // own right or through a group, and a root the chat policy allows. It is
  // asked of the live database on purpose, so a revoked access is gone from
  // here the moment it is gone from the stream.
  const rootIds = [...new Set(nodes.map((node) => node.root_id))];
  const allowedRootIds = new Set<string>();
  for (const rootId of rootIds) {
    if (await canSyncRoot(workspace.id, workspace.user.id, rootId)) {
      allowedRootIds.add(rootId);
    }
  }

  const allowedNodes = nodes.filter((node) => allowedRootIds.has(node.root_id));
  if (allowedNodes.length === 0) {
    return [];
  }

  const rows = await database
    .selectFrom('node_updates')
    .leftJoin('documents', (join) =>
      join
        .onRef('documents.id', '=', 'node_updates.node_id')
        .onRef('documents.workspace_id', '=', 'node_updates.workspace_id')
    )
    .selectAll('node_updates')
    .select('documents.id as document_id')
    .where('node_updates.workspace_id', '=', workspace.id)
    // Each node is asked for from where that node stands, so a node the
    // caller is nearly current on does not spend the answer's room on
    // updates it already holds.
    .where((eb) =>
      eb.or(
        allowedNodes.map((node) =>
          eb.and([
            eb('node_updates.node_id', '=', node.id),
            eb(
              'node_updates.revision',
              '>',
              (after.get(node.id) ?? 0n).toString()
            ),
          ])
        )
      )
    )
    // The same check the node update stream applies, so an update cannot be
    // read through this route that the stream would not have sent.
    .where(
      chatPolicyAllowsNode(
        sql.ref('node_updates.node_id'),
        sql.ref('node_updates.workspace_id')
      )
    )
    .orderBy('node_updates.revision', 'asc')
    .limit(limits.updates)
    .execute();

  // Both limits cut the end of one list held in revision order, so what is
  // handed over is, for every node in it, an unbroken run starting where the
  // caller stood. The stream carries on from where this stopped without a
  // gap, and re-sends what was handed over here, which changes nothing: a
  // device ignores an update whose revision it already holds.
  const updates: NodeCatchUpUpdate[] = [];
  let bytes = 0;
  for (const row of rows) {
    const update: NodeCatchUpUpdate = {
      id: row.id,
      nodeId: row.node_id,
      rootId: row.root_id,
      workspaceId: row.workspace_id,
      revision: row.revision.toString(),
      hasDocument: row.document_id !== null,
      data: encodeState(row.data),
      createdAt: row.created_at.toISOString(),
      createdBy: row.created_by,
      mergedUpdates: row.merged_updates,
    };

    const size = JSON.stringify(update).length;
    // One update larger than the whole allowance is still handed over, on its
    // own. Refusing it would answer nothing while the caller keeps asking.
    if (updates.length > 0 && bytes + size > limits.bytes) {
      break;
    }

    updates.push(update);
    bytes += size;
  }

  return updates;
};
