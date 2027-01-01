import { sql, type Kysely, type Transaction } from 'kysely';
import { cloneDeep, isEqual } from 'lodash-es';

import {
  adaptLateFields,
  adaptLateView,
  CanCreateNodeContext,
  CanDeleteNodeContext,
  CanUpdateAttributesContext,
  carryLateValues,
  CreateNodeMutationData,
  DeleteNodeMutationData,
  extractNodeCollaborators,
  extractNodeRole,
  FieldValue,
  generateId,
  getNodeModel,
  hasNodeRole,
  IdType,
  Node,
  NodeAttributes,
  MutationStatus,
  UserStatus,
  NodeState,
  NodeCatchUpRequest,
  NodeCatchUpUpdate,
  nodeCatchUpUpdateLimit,
  nodeCatchUpByteLimit,
  nodeMetadataSchema,
  nodeTypeHasCollaborators,
  preserveFileUploadDigest,
  UpdateNodeMutationData,
} from '@colanode/core';
import { decodeState, encodeState, mergeUpdates, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import {
  CreateCollaboration,
  type DatabaseSchema,
  SelectCollaboration,
  SelectNode,
  SelectNodeUpdate,
} from '@colanode/server/data/schema';
import { AskTogether } from '@colanode/server/lib/ask-together';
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
import {
  createInDeletedNode,
  editDeletedNode,
  isBeingDeleted,
} from '@colanode/server/lib/deleted-node-edits';
import {
  isKeptWhenDeleted,
  keepDeletedNode,
} from '@colanode/server/lib/deleted-nodes';
import { eventBus } from '@colanode/server/lib/event-bus';
import { canSyncRoot, findSyncReaders } from '@colanode/server/lib/groups';
import { createLogger } from '@colanode/server/lib/logger';
import {
  nodeTiming,
  nodeTimingEnabled,
} from '@colanode/server/lib/node-create-timing';
import {
  deleteStoredFile,
  deleteUploadRow,
} from '@colanode/server/lib/storage/stored-files';
import {
  findRaisedCollaborators,
  includesSuspendedMember,
} from '@colanode/server/lib/suspended-members';
import { jobService } from '@colanode/server/services/job-service';
import { WorkspaceContext } from '@colanode/server/types/api';
import {
  ConcurrentUpdateResult,
  CreateNodeInput,
  UpdateNodeInput,
} from '@colanode/server/types/nodes';

const logger = createLogger('server:lib:nodes');

const UPDATE_RETRIES_LIMIT = 10;

const collaboratorsBelongToWorkspace = async (
  workspaceId: string,
  collaboratorIds: string[],
  connection: Kysely<DatabaseSchema> = database
): Promise<boolean> => {
  if (collaboratorIds.length === 0) return true;
  const users = await connection
    .selectFrom('users')
    .select('id')
    .where('id', 'in', collaboratorIds)
    .where('workspace_id', '=', workspaceId)
    .where('status', '=', UserStatus.Active)
    .where('role', '!=', 'none')
    .execute();
  return users.length === collaboratorIds.length;
};

/** Whether everybody a change lets in is an active member. */
export const hasAllowedCollaborators = async (
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  before: NodeAttributes | null,
  after: NodeAttributes
): Promise<boolean> => {
  const held = before ? extractNodeCollaborators(before) : {};
  const next = extractNodeCollaborators(after);
  if (
    after.type === 'space' &&
    (await includesSuspendedMember(trx, findRaisedCollaborators(held, next)))
  )
    return false;
  return collaboratorsBelongToWorkspace(
    workspaceId,
    Object.keys(next).filter((id) => held[id] !== next[id]),
    trx
  );
};

const canWriteNodeAttributes = async (
  workspaceId: string,
  attributes: NodeAttributes,
  isParentAllowed = false
): Promise<boolean> => {
  if (
    attributes.metadata !== undefined &&
    !nodeMetadataSchema.safeParse(attributes.metadata).success
  )
    return false;
  if (config.chat.enabled) return true;
  if (attributes.type === 'chat' || attributes.type === 'channel') return false;
  if (isParentAllowed) return true;
  if (!('parentId' in attributes) || !attributes.parentId) return true;
  return canReadChatNode(workspaceId, attributes.parentId);
};

const readAttribute = (attributes: NodeAttributes | null, key: string) =>
  (attributes as Record<string, unknown> | null)?.[key] ?? null;

/**
 * Whether a client may write these attributes, whatever its role on the node.
 * Only the keys that decide access are looked at. A key that is already there
 * may stay or be removed, so nodes that carry one can still be edited.
 */
const canClientWriteAttributes = (
  previous: NodeAttributes | null,
  next: NodeAttributes
): boolean => {
  if (previous && previous.type !== next.type) return false;

  const keeps = (key: string) => {
    const value = readAttribute(next, key);
    return value === null || isEqual(value, readAttribute(previous, key));
  };
  // Only publishing an approved version sets a publication.
  return (
    keeps('publicationId') &&
    (nodeTypeHasCollaborators(next.type) || keeps('collaborators'))
  );
};

/**
 * A row is listed under the database it names. When that is not the one it is
 * in, writing it takes the same role there: people can hold a role on one part
 * of a space alone.
 */
export const canNameDatabase = async (
  { id: workspaceId, user }: WorkspaceContext,
  previous: NodeAttributes | null,
  next: NodeAttributes
): Promise<boolean> => {
  if (next.type !== 'record' || next.databaseId === next.parentId) return true;
  const tree = await fetchNodeTree(next.databaseId);
  // A row can outlive the database it names. It is listed nowhere then.
  if (!tree.length && previous?.type === 'record')
    return previous.databaseId === next.databaseId;
  if (tree.some((node) => node.workspace_id !== workspaceId)) return false;
  const role = extractNodeRole(tree.map(mapNode), user.id, user.groupRoles);
  return role !== null && hasNodeRole(role, 'collaborator');
};

export const mapNode = (node: SelectNode): Node => {
  const attributes = node.attributes as NodeAttributes;
  // The columns come last: attributes are written by clients and must not
  // stand in for the identity or the creator of the node.
  return {
    parentId: node.parent_id,
    ...attributes,
    id: node.id,
    rootId: node.root_id,
    createdAt: node.created_at.toISOString(),
    createdBy: node.created_by,
    updatedAt: node.updated_at?.toISOString() ?? null,
    updatedBy: node.updated_by ?? null,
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

/**
 * Waits for a move into or out of a Space, and holds off the next one until
 * the transaction ends. A tombstone written without this could get its
 * revision ahead of those of the move, and devices would skip the others.
 */
export const waitForSpaceMoves = async (
  trx: Transaction<DatabaseSchema>,
  rootId: string
) => {
  await trx
    .selectFrom('node_paths')
    .select('level')
    .where('ancestor_id', '=', rootId)
    .where('descendant_id', '=', rootId)
    .forShare()
    .execute();
};

const fetchTombstoneRoots = async (
  nodeId: string,
  connection: Kysely<DatabaseSchema> = database
) =>
  connection
    .selectFrom('node_tombstones')
    .select(['root_id', 'workspace_id'])
    .where('id', '=', nodeId)
    .orderBy('root_id')
    .execute();

/**
 * Answers a creation of a node that was deleted since. The creation did take
 * place, so the device is told so. It can have read past the tombstone by now
 * and still show the node, so the tombstone is handed out once more.
 */
const answerDeletedNode = async (
  workspaceId: string,
  nodeId: string,
  tombstones: { root_id: string; workspace_id: string }[]
): Promise<MutationStatus> => {
  if (tombstones.some((row) => row.workspace_id !== workspaceId))
    return MutationStatus.NOT_FOUND;

  await database.transaction().execute(async (trx) => {
    for (const { root_id } of tombstones) await waitForSpaceMoves(trx, root_id);
    // Nothing is waited for any more once a revision has been taken. It is
    // taken by an insert, as that of every other tombstone.
    await trx
      .selectFrom('node_tombstones')
      .select('id')
      .where('id', '=', nodeId)
      .where('workspace_id', '=', workspaceId)
      .orderBy('root_id')
      .forUpdate()
      .execute();
    await sql`
      INSERT INTO node_tombstones
        (id, root_id, workspace_id, node_revision, deleted_at, deleted_by)
      SELECT id, root_id, workspace_id, node_revision, deleted_at, deleted_by
      FROM node_tombstones
      WHERE id = ${nodeId} AND workspace_id = ${workspaceId}
      ON CONFLICT (id, root_id) DO UPDATE SET revision = excluded.revision
    `.execute(trx);
  });
  for (const { root_id } of tombstones)
    eventBus.publish({
      type: 'node.deleted',
      nodeId,
      rootId: root_id,
      workspaceId,
    });
  return MutationStatus.OK;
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
  connection: Kysely<DatabaseSchema> = database,
  lock = false
): Promise<SelectNode[]> => {
  const tree = connection
    .selectFrom('nodes')
    .selectAll()
    .innerJoin('node_paths', 'nodes.id', 'node_paths.ancestor_id')
    .where('node_paths.descendant_id', '=', nodeId)
    .orderBy('node_paths.level', 'desc');

  return (lock ? tree.forShare(['nodes', 'node_paths']) : tree).execute();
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

  try {
    const result = await database
      .transaction()
      .execute((trx) => persistNodeCreation(trx, input));
    if (!result) return false;
    const { createdCollaborations } = result;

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

export async function persistNodeCreation(
  trx: Transaction<DatabaseSchema>,
  input: CreateNodeInput
) {
  const model = getNodeModel(input.attributes.type);
  const ydoc = new YDoc();
  const update = ydoc.update(model.attributesSchema, input.attributes);

  if (!update) {
    return null;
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
}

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
  let updatedAttributes = input.updater(cloneDeep(currentAttributes));
  if (!updatedAttributes) {
    return { type: 'error', error: 'Failed to update node' };
  }
  if (currentAttributes.type === 'file' && updatedAttributes.type === 'file')
    updatedAttributes = preserveFileUploadDigest(
      currentAttributes,
      updatedAttributes
    );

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

export function publishNodeCreation(
  result: NonNullable<Awaited<ReturnType<typeof persistNodeCreation>>>
) {
  const node = result.createdNode;
  eventBus.publish({
    type: 'node.created',
    nodeId: node.id,
    rootId: node.root_id,
    workspaceId: node.workspace_id,
  });
  for (const collaboration of result.createdCollaborations) {
    eventBus.publish({
      type: 'collaboration.created',
      collaboratorId: collaboration.collaborator_id,
      nodeId: node.id,
      workspaceId: node.workspace_id,
    });
  }
}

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
      root_id: node.root_id,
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

/**
 * Brings what a device wrote before it knew of a change of a column's type to
 * the column as it is now. `isCurrent` says, once the write holds the Space,
 * whether the columns it was read with are still the ones there.
 */
export const adaptLateAttributes = async (
  before: NodeAttributes | null,
  after: NodeAttributes,
  tree: SelectNode[]
): Promise<{
  attributes: NodeAttributes;
  isCurrent: (trx: Transaction<DatabaseSchema>) => Promise<boolean>;
}> => {
  const asIs = { attributes: after, isCurrent: async () => true };
  if (after.type === 'database') {
    if (before?.type !== 'database') return asIs;
    const fields = adaptLateFields(before.fields, after.fields);
    return isEqual(fields, after.fields)
      ? asIs
      : { ...asIs, attributes: { ...after, fields } };
  }
  if (after.type !== 'record' && after.type !== 'database_view') return asIs;

  const databaseId =
    after.type === 'record' ? after.databaseId : after.parentId;
  const node =
    tree.find(({ id }) => id === databaseId) ?? (await fetchNode(databaseId));
  if (node?.attributes.type !== 'database') return asIs;
  const { fields } = node.attributes;
  let attributes: NodeAttributes = after;
  if (after.type === 'database_view') {
    const view = adaptLateView(after, fields);
    if (!isEqual(view, after)) attributes = view;
  } else {
    const changes = carryLateValues(
      before?.type === 'record' ? before.fields : {},
      after.fields,
      fields
    );
    if (Object.keys(changes).length)
      attributes = {
        ...after,
        fields: Object.fromEntries(
          Object.entries({ ...after.fields, ...changes }).filter(
            (entry): entry is [string, FieldValue] => entry[1] !== null
          )
        ),
      };
  }
  return {
    attributes,
    isCurrent: async (trx) => {
      const current = await trx
        .selectFrom('nodes')
        .select('revision')
        .where('id', '=', databaseId)
        .executeTakeFirst();
      return !current || current.revision === node.revision;
    },
  };
};

class NodeDeletedError extends Error {}

export const createNodeFromMutation = async (
  workspace: WorkspaceContext,
  mutation: CreateNodeMutationData
): Promise<MutationStatus> => {
  const lap = nodeTimingEnabled ? nodeTiming.getStore()?.laps() : undefined;
  // Asked for together, as an import creates many nodes one after another.
  const known = await database
    .selectFrom('nodes')
    .select(['workspace_id', sql<string | null>`null`.as('left_root_id')])
    .where('id', '=', mutation.nodeId)
    .unionAll(
      database
        .selectFrom('node_tombstones')
        .select(['workspace_id', 'root_id as left_root_id'])
        .where('id', '=', mutation.nodeId)
    )
    .execute();
  lap?.('existing');
  const existingNode = known.find((row) => row.left_root_id === null);
  if (existingNode) {
    return existingNode.workspace_id === workspace.id
      ? MutationStatus.OK
      : MutationStatus.NOT_FOUND;
  }
  const tombstones = known.flatMap(({ workspace_id, left_root_id }) =>
    left_root_id ? [{ workspace_id, root_id: left_root_id }] : []
  );
  if (tombstones.length > 0)
    return answerDeletedNode(workspace.id, mutation.nodeId, tombstones);

  const ydoc = new YDoc(mutation.data);
  let attributes = ydoc.getObject<NodeAttributes>();
  lap?.('decode');
  if (!canClientWriteAttributes(null, attributes)) {
    return MutationStatus.FORBIDDEN;
  }
  const model = getNodeModel(attributes.type);

  let parentId: string | null = null;

  if (attributes.type !== 'space' && attributes.type !== 'chat') {
    parentId = attributes.parentId;
  } else if (readAttribute(attributes, 'parentId') !== null) {
    // These are roots. One that names a parent would be listed under it.
    return MutationStatus.FORBIDDEN;
  }

  const tree = parentId ? await fetchNodeTree(parentId) : [];
  lap?.('ancestors');
  if (parentId && tree.length === 0) {
    return (await canWriteNodeAttributes(workspace.id, attributes, true))
      ? ((await createInDeletedNode(workspace, mutation, parentId, ydoc)) ??
          MutationStatus.INTERNAL_SERVER_ERROR)
      : MutationStatus.FORBIDDEN;
  }
  if (
    parentId &&
    (tree.at(-1)?.id !== parentId ||
      tree.some((node) => node.workspace_id !== workspace.id))
  ) {
    return MutationStatus.NOT_FOUND;
  }
  if (await isBeingDeleted(tree)) return MutationStatus.INTERNAL_SERVER_ERROR;
  const allowed = await canWriteNodeAttributes(workspace.id, attributes);
  lap?.('writePolicy');
  if (!allowed) return MutationStatus.FORBIDDEN;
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

  if (
    !model.canCreate(canCreateNodeContext) ||
    !(await canNameDatabase(workspace, null, attributes))
  ) {
    return MutationStatus.FORBIDDEN;
  }

  // A row made on a device that had not seen a change of a column's type.
  const late = await adaptLateAttributes(null, attributes, tree);
  if (late.attributes !== attributes) {
    ydoc.update(model.attributesSchema, late.attributes);
    attributes = ydoc.getObject<NodeAttributes>();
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
    lap?.('authorize');
    const result = await database.transaction().execute(async (trx) => {
      lap?.('transactionStart');
      if (
        !(await collaboratorsBelongToWorkspace(
          workspace.id,
          collaborationsToCreate.map((row) => row.collaborator_id),
          trx
        ))
      ) {
        return null;
      }
      if (parentId) {
        // Held until the node is there, so that none of what it is in can be
        // deleted without it. Moves come first, and then the deepest node, as
        // everywhere else that takes several of these.
        await waitForSpaceMoves(trx, rootId);
        const ids = tree.map((node) => node.id).reverse();
        const held = await trx
          .selectFrom('nodes')
          .select('root_id')
          .where('id', 'in', ids)
          .where('workspace_id', '=', workspace.id)
          .orderBy(sql`array_position(${ids}::varchar[], id)`)
          .forKeyShare()
          .execute();
        if (held.length < ids.length) return 'gone' as const;
        if (held.some((node) => node.root_id !== rootId)) return null;
      }
      if (
        attributes.type === 'space' &&
        (!(await canCreateSpace(workspace, trx)) ||
          (await includesSuspendedMember(
            trx,
            Object.keys(attributes.collaborators)
          )))
      ) {
        return null;
      }
      const data = ydoc.getState();
      lap?.('encode');
      const createdNodeUpdate = await trx
        .insertInto('node_updates')
        .returningAll()
        .values({
          id: mutation.updateId,
          node_id: mutation.nodeId,
          root_id: rootId,
          workspace_id: workspace.id,
          data,
          created_at: new Date(mutation.createdAt),
          created_by: workspace.user.id,
        })
        .executeTakeFirst();

      lap?.('insertUpdate');
      if (!createdNodeUpdate) {
        throw new Error('Failed to create node update');
      }
      if (!(await late.isCurrent(trx)))
        throw new Error('The columns of the database changed');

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
      // The same creation, sent twice, can have been carried out and undone by
      // a deletion since the look above. Nobody else can create the node while
      // this row is held, so nothing comes in between any more.
      if ((await fetchTombstoneRoots(mutation.nodeId, trx)).length > 0)
        throw new NodeDeletedError();
      lap?.('insertNode');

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

    lap?.('transactionEnd');
    if (!result) return MutationStatus.FORBIDDEN;
    if (result === 'gone') {
      // Sent again, it goes the way of what it is in.
      return config.trash.days > 0
        ? MutationStatus.INTERNAL_SERVER_ERROR
        : MutationStatus.NOT_FOUND;
    }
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

    lap?.('publish');
    return MutationStatus.CREATED;
  } catch (error) {
    if (error instanceof NodeDeletedError)
      return answerDeletedNode(
        workspace.id,
        mutation.nodeId,
        await fetchTombstoneRoots(mutation.nodeId)
      );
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
      return existingNodeUpdate.workspace_id === workspace.id
        ? MutationStatus.OK
        : MutationStatus.NOT_FOUND;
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

/** Puts an edit into a node, whether or not it was deleted since. */
export const applyNodeEdit = async (
  workspace: WorkspaceContext,
  node: SelectNode,
  tree: SelectNode[],
  ydoc: YDoc,
  mutation: UpdateNodeMutationData,
  isHeld = false
) => {
  const previousAttributes = ydoc.getObject<NodeAttributes>();
  const previousMetadata = previousAttributes.metadata;
  let update = decodeState(mutation.data);
  ydoc.applyUpdate(update);

  let attributes = ydoc.getObject<NodeAttributes>();
  if (
    !canClientWriteAttributes(previousAttributes, attributes) ||
    !(await canWriteNodeAttributes(workspace.id, attributes, isHeld))
  ) {
    return 'refused';
  }
  // Older clients treat unknown fields as plain values or omit them from
  // editor snapshots. Preserve independent metadata changes during such edits.
  if (previousMetadata !== undefined && !ydoc.hasRecord('metadata')) {
    const restored = ydoc.update(getNodeModel(node.type).attributesSchema, {
      ...attributes,
      metadata: previousMetadata,
    });
    if (restored) update = mergeUpdates([update, restored]);
    attributes = ydoc.getObject<NodeAttributes>();
  }
  if (previousAttributes.type === 'file' && attributes.type === 'file') {
    const preserved = preserveFileUploadDigest(previousAttributes, attributes);
    if (preserved !== attributes) {
      const restored = ydoc.update(
        getNodeModel('file').attributesSchema,
        preserved
      );
      if (restored) update = mergeUpdates([update, restored]);
      attributes = ydoc.getObject<NodeAttributes>();
    }
  }
  const late = await adaptLateAttributes(previousAttributes, attributes, tree);
  if (late.attributes !== attributes) {
    const carried = ydoc.update(
      getNodeModel(node.type).attributesSchema,
      late.attributes
    );
    if (carried) update = mergeUpdates([update, carried]);
    attributes = ydoc.getObject<NodeAttributes>();
  }
  // Parent changes must use the authorized subtree move transaction.
  if (
    ('parentId' in attributes ? attributes.parentId : null) !== node.parent_id
  ) {
    return 'moved';
  }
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
  if (
    !model.canUpdateAttributes(canUpdateNodeContext) ||
    !(await canNameDatabase(workspace, previousAttributes, attributes))
  )
    return 'refused';
  return { attributes, update, isCurrent: late.isCurrent };
};

const tryUpdateNodeFromMutation = async (
  workspace: WorkspaceContext,
  mutation: UpdateNodeMutationData
): Promise<ConcurrentUpdateResult<MutationStatus>> => {
  const tree = await fetchNodeTree(mutation.nodeId);
  if (tree.length === 0) {
    const status = await editDeletedNode(workspace, mutation);
    return status === null
      ? { type: 'retry' }
      : { type: 'success', output: status };
  }

  const node = tree[tree.length - 1];
  if (!node || node.id !== mutation.nodeId) {
    return { type: 'success', output: MutationStatus.NOT_FOUND };
  }
  if (tree.some((ancestor) => ancestor.workspace_id !== workspace.id)) {
    return { type: 'success', output: MutationStatus.NOT_FOUND };
  }

  if (await isBeingDeleted(tree))
    return { type: 'success', output: MutationStatus.INTERNAL_SERVER_ERROR };

  const nodeUpdates = await fetchNodeUpdates(mutation.nodeId);
  const edit = await applyNodeEdit(
    workspace,
    node,
    tree,
    new YDoc(nodeUpdates.map(({ data }) => data)),
    mutation
  );
  if (edit === 'moved') {
    // The hierarchy can change between the tree read and the state read.
    // Retry against that committed revision before classifying a parent
    // change as an unauthorized mutation.
    const latest = await fetchNode(node.id);
    if (latest && latest.revision !== node.revision) {
      return { type: 'retry' };
    }
  }
  if (edit === 'moved' || edit === 'refused')
    return { type: 'success', output: MutationStatus.FORBIDDEN };
  const { attributes, update } = edit;

  const collaboratorChanges = checkCollaboratorChanges(
    node.attributes,
    attributes
  );

  try {
    const result = await database.transaction().execute(async (trx) => {
      if (
        !(await hasAllowedCollaborators(
          trx,
          workspace.id,
          node.attributes,
          attributes
        ))
      )
        return null;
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
      if (!(await edit.isCurrent(trx)))
        throw new Error('The columns of the database changed');

      const updatedNode = await trx
        .updateTable('nodes')
        .returningAll()
        .set({
          attributes: JSON.stringify(attributes),
          updated_at: new Date(mutation.createdAt),
          updated_by: workspace.user.id,
          revision: createdNodeUpdate.revision,
        })
        .where('id', '=', mutation.nodeId)
        .where('workspace_id', '=', workspace.id)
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

    if (!result) {
      return { type: 'success', output: MutationStatus.FORBIDDEN };
    }
    const { createdCollaborations, updatedCollaborations } = result;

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
  for (let count = 0; count < UPDATE_RETRIES_LIMIT; count++) {
    const status = await tryDeleteNodeFromMutation(workspace, mutation);
    if (status !== null) return status;
  }
  return MutationStatus.INTERNAL_SERVER_ERROR;
};

/** Deletes a node for good. False if it is not in this Space any more. */
const deleteAtOnce = (
  workspace: WorkspaceContext,
  mutation: DeleteNodeMutationData,
  node: SelectNode
): Promise<boolean> =>
  database.transaction().execute(async (trx) => {
    await waitForSpaceMoves(trx, node.root_id);
    const deletedNode = await trx
      .deleteFrom('nodes')
      .returningAll()
      .where('id', '=', mutation.nodeId)
      .where('workspace_id', '=', workspace.id)
      .where('root_id', '=', node.root_id)
      .executeTakeFirst();

    if (!deletedNode) {
      return false;
    }

    const createdTombstone = await trx
      .insertInto('node_tombstones')
      .returningAll()
      .values({
        id: node.id,
        root_id: node.root_id,
        workspace_id: node.workspace_id,
        node_revision: deletedNode.revision,
        deleted_at: new Date(mutation.deletedAt),
        deleted_by: workspace.user.id,
      })
      .executeTakeFirst();

    if (!createdTombstone) {
      throw new Error('Failed to create tombstone');
    }

    return true;
  });

/** Null means the node went to another Space, where access may differ. */
const tryDeleteNodeFromMutation = async (
  workspace: WorkspaceContext,
  mutation: DeleteNodeMutationData
): Promise<MutationStatus | null> => {
  const tree = await fetchNodeTree(mutation.nodeId);
  if (tree.length === 0) {
    return MutationStatus.OK;
  }

  const node = tree[tree.length - 1];
  if (!node || node.id !== mutation.nodeId) {
    return MutationStatus.OK;
  }
  if (tree.some((ancestor) => ancestor.workspace_id !== workspace.id)) {
    return MutationStatus.NOT_FOUND;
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

  const isKept = isKeptWhenDeleted(node, tree[0]!);
  const deletedNode = isKept
    ? await keepDeletedNode(
        node,
        tree.slice(0, -1).map((ancestor) => ancestor.id),
        workspace.user.id
      )
    : await deleteAtOnce(workspace, mutation, node);
  if (!deletedNode) return null;

  if (node.type === 'file' && !isKept) {
    const upload = await database
      .selectFrom('uploads')
      .selectAll()
      .where('file_id', '=', mutation.nodeId)
      .executeTakeFirst();

    if (upload) {
      try {
        await deleteStoredFile(upload);
        await deleteUploadRow(upload.file_id, upload.upload_id);
      } catch (error) {
        // The cleanup below removes it as well, and the node is gone already.
        logger.warn(error, 'Could not remove the file of a deleted node');
      }
    }
  }

  eventBus.publish({
    type: 'node.deleted',
    nodeId: mutation.nodeId,
    rootId: node.root_id,
    workspaceId: workspace.id,
  });

  try {
    await jobService.addJob({
      type: 'node.clean',
      nodeId: mutation.nodeId,
      parentId: node.parent_id,
      workspaceId: workspace.id,
      userId: workspace.user.id,
    });
  } catch (error) {
    // The deletion stands. The scan for unfinished cleanups finds this one.
    logger.error(error, 'Could not queue the cleanup of a deleted node');
  }

  return MutationStatus.OK;
};

/**
 * Reads the merged CRDT state of the given nodes.
 *
 * A client keeps a node's state only while it has a use for it, so it comes
 * back here when it needs one again. The state is not stored: it is the merge
 * of the node's update chain, which is what the client would have built had it
 * kept every update it was sent.
 *
 * An id is left out of the answer when the node is gone, belongs to another
 * workspace, or sits under a root the caller may not sync. The gate is the one
 * the node update stream uses for a root, so nothing can be read here that the
 * stream would not have sent.
 */
export const readNodeStates = async (
  workspace: WorkspaceContext,
  ids: string[]
): Promise<NodeState[]> => {
  const uniqueIds = [...new Set(ids)].sort();
  if (uniqueIds.length === 0) {
    return [];
  }

  // Everybody who was sent the same changes asks for the same nodes now.
  const { states, readers } = await sameStates.ask(
    JSON.stringify([workspace.id, uniqueIds]),
    workspace.user.id
  );
  return states.flatMap(({ rootId, state }) =>
    readers.get(rootId)?.has(workspace.user.id) ? state : []
  );
};

const sameStates = new AskTogether(async (key, userIds: string[]) => {
  const [workspaceId, ids] = JSON.parse(key) as [string, string[]];
  // The revision a state is handed out with has to describe that state, so
  // both are read from one snapshot. Read apart, a write landing between them
  // would give the caller a revision it has not been told everything about,
  // and the next update would be skipped on its own revision check.
  const states = await database
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute(async (trx) => readStatesInSnapshot(trx, workspaceId, ids));

  // The gate the sync stream itself puts on a root, rather than a reading of
  // the collaborations table of this route's own: an active user of an active
  // workspace whose role has not been taken away, reaching the space in their
  // own right or through a group, and a root the chat policy allows. It is
  // asked of the live database on purpose, so a revoked access is gone from
  // here the moment it is gone from the stream. That is also why it is asked
  // after the states were read, and for each person who asked for them.
  const readers = new Map<
    string,
    Awaited<ReturnType<typeof findSyncReaders>>
  >();
  for (const { rootId } of states)
    if (!readers.has(rootId))
      readers.set(
        rootId,
        await findSyncReaders(workspaceId, rootId, rootId, userIds)
      );
  return { states, readers };
});

const readStatesInSnapshot = async (
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  ids: string[]
): Promise<{ rootId: string; state: NodeState }[]> => {
  const revisions = await trx
    .selectFrom('nodes')
    .select(['id', 'root_id', 'revision'])
    .where('id', 'in', ids)
    .where('workspace_id', '=', workspaceId)
    .execute();
  if (revisions.length === 0) return [];

  const updates = await trx
    .selectFrom('node_updates')
    .select(['node_id', 'data'])
    .where(
      'node_id',
      'in',
      revisions.map((node) => node.id)
    )
    // The same check the node update stream applies, so a state cannot be
    // read through this route that the stream would not have sent.
    .where(
      chatPolicyAllowsNode(
        sql.ref('node_updates.node_id'),
        sql.ref('node_updates.workspace_id')
      )
    )
    .where('workspace_id', '=', workspaceId)
    .orderBy('revision', 'asc')
    .execute();

  const updatesByNode = new Map<string, Uint8Array[]>();
  for (const update of updates) {
    const existing = updatesByNode.get(update.node_id);
    if (existing) {
      existing.push(update.data);
    } else {
      updatesByNode.set(update.node_id, [update.data]);
    }
  }

  const states: { rootId: string; state: NodeState }[] = [];
  for (const node of revisions) {
    const nodeUpdates = updatesByNode.get(node.id);
    if (!nodeUpdates || nodeUpdates.length === 0) {
      continue;
    }

    states.push({
      rootId: node.root_id,
      state: {
        id: node.id,
        revision: node.revision,
        state: encodeState(mergeUpdates(nodeUpdates)),
      },
    });
  }

  return states;
};

/**
 * The updates a device is missing for the nodes it names. The node update
 * stream hands a space out in revision order, so a node far down that order
 * stays stale for as long as the space takes to read. A reader looking at one
 * of those nodes should not have to wait for its turn, so this hands over the
 * same rows the stream would have, for those nodes alone.
 *
 * The response contains a bounded prefix of updates the regular stream
 * would send. The stream keeps its own cursor and delivers omitted updates.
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

  // Taking an update after an oversized one could advance that node's
  // revision before regular sync delivers the missing update.
  const updates: NodeCatchUpUpdate[] = [];
  let bytes = Buffer.byteLength(JSON.stringify({ updates }));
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

    const size =
      Buffer.byteLength(JSON.stringify(update)) + (updates.length ? 1 : 0);
    if (bytes + size > limits.bytes) {
      break;
    }

    updates.push(update);
    bytes += size;
  }

  return updates;
};
