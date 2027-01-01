import { sql, type Transaction } from 'kysely';

import {
  type CanCreateNodeContext,
  type CreateNodeMutationData,
  extractNodeRole,
  FileStatus,
  generateId,
  getNodeModel,
  type GroupRoles,
  IdType,
  MutationStatus,
  type NodeAttributes,
  type UpdateDocumentMutationData,
  type UpdateNodeMutationData,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type {
  DatabaseSchema,
  SelectDeletedNode,
  SelectNode,
  SelectNodeDeletion,
} from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import {
  asNode,
  isInConversation,
  readPlaceOfDeleted,
} from '@colanode/server/lib/deleted-node-access';
import { lockDeletion, writeTrash } from '@colanode/server/lib/deleted-nodes';
import {
  applyDocumentEdit,
  persistDocumentEdit,
} from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  getPageRoles,
  getUserSpaceGroupRoles,
} from '@colanode/server/lib/groups';
import {
  adaptLateAttributes,
  applyNodeEdit,
  canNameDatabase,
  fetchNodeUpdates,
  hasAllowedCollaborators,
  mapNode,
  waitForSpaceMoves,
} from '@colanode/server/lib/nodes';
import type { WorkspaceContext } from '@colanode/server/types/api';

/*
 * Edits that arrive after what they change was deleted. They are put into what
 * is kept, just as they would have been before, so that restoring it brings
 * them back too. Nothing is restored by them, and no device is sent them.
 */

type Trx = Transaction<DatabaseSchema>;

type HeldNode = {
  trx: Trx;
  deletion: SelectNodeDeletion;
  node: SelectNode;
  /** From the Space down to the node, as it was. */
  tree: SelectNode[];
  retained: SelectDeletedNode[];
  /** With what their groups give them there. */
  workspace: WorkspaceContext;
};

/** Whether the node is on its way to the trash, with something it is in. */
export const isBeingDeleted = async (tree: SelectNode[]): Promise<boolean> => {
  const parentId = tree[0]?.parent_id;
  if (!parentId) return false;
  const parent = await database
    .selectFrom('deleted_nodes')
    .select('id')
    .where('id', '=', parentId)
    .executeTakeFirst();
  return !!parent;
};

const readHeldNode = async (
  trx: Trx,
  workspace: WorkspaceContext,
  deletion: SelectNodeDeletion,
  nodeId: string
): Promise<HeldNode | null> => {
  const { rows } = await sql<SelectDeletedNode>`
    WITH RECURSIVE path AS (
      SELECT held.*, 0 AS level FROM deleted_nodes held
      WHERE held.id = ${nodeId} AND held.deletion_id = ${deletion.node_id}
      UNION ALL
      SELECT held.*, path.level + 1 FROM path
      JOIN deleted_nodes held ON held.id = path.parent_id
        AND held.deletion_id = path.deletion_id
      WHERE path.id <> path.deletion_id
    )
    SELECT * FROM path ORDER BY level DESC
  `.execute(trx);
  const [top] = rows;
  const held = rows.at(-1);
  if (!top || !held || top.id !== deletion.node_id) return null;
  const { user } = workspace;
  const place = await readPlaceOfDeleted(
    {
      trx,
      user: {
        ...user,
        workspaceId: workspace.id,
        groupRoles: (user.groupRoles ?? {}) as GroupRoles,
      },
    },
    deletion,
    top
  );
  if (!place) return null;
  const tree = [...place.above, ...rows.map(asNode)];
  if (!config.chat.enabled && isInConversation(tree.map(({ id }) => id)))
    return null;
  return {
    trx,
    deletion,
    node: asNode(held),
    tree,
    retained: rows,
    workspace: {
      ...workspace,
      user: { ...user, groupRoles: place.groupRoles },
    },
  };
};

const findDeletion = (nodeId: string, workspaceId: string, trx?: Trx) =>
  (trx ?? database)
    .selectFrom('deleted_nodes')
    .innerJoin(
      'node_deletions',
      'node_deletions.node_id',
      'deleted_nodes.deletion_id'
    )
    .selectAll('node_deletions')
    .where('deleted_nodes.id', '=', nodeId)
    .where('deleted_nodes.workspace_id', '=', workspaceId)
    .executeTakeFirst();

/**
 * Writes to something in the trash, while nobody restores or removes it. Null
 * means that somebody just did, and that it has to be looked up again.
 */
const writeHeld = async (
  workspace: WorkspaceContext,
  nodeId: string,
  write: (held: HeldNode) => Promise<MutationStatus>
): Promise<MutationStatus | null> => {
  const found = await findDeletion(nodeId, workspace.id);
  if (!found) return MutationStatus.NOT_FOUND;
  return writeTrash(async (trx) => {
    await waitForSpaceMoves(trx, found.root_id);
    const deletion = await lockDeletion(trx, found.node_id);
    if (!deletion) return null;
    if (deletion.purging_at) return MutationStatus.NOT_FOUND;
    const held = await readHeldNode(trx, workspace, deletion, nodeId);
    return held ? write(held) : MutationStatus.NOT_FOUND;
  });
};

// A retained grant can keep a queued body edit, but only inside a Space the
// author can still open. It does not grant access to anything in the trash.
const readRetainedPageRoles = async (held: HeldNode): Promise<GroupRoles> => {
  const { deletion, node, retained, tree, trx, workspace } = held;
  const space = tree[0];
  if (
    node.type !== 'page' ||
    space?.type !== 'space' ||
    space.id !== deletion.root_id ||
    space.id === deletion.node_id
  )
    return {};

  const pages = retained.filter((part) => part.attributes.type === 'page');
  const grants = pages.flatMap((page) =>
    (page.group_grants ?? [])
      .filter((grant) => grant.include_everything && grant.role === 'editor')
      .map((grant) => ({
        page_id: page.id,
        role: grant.role,
        groupId: grant.group_id,
      }))
  );
  const direct = pages.flatMap((page) =>
    (page.page_shares ?? [])
      .filter(
        (share) =>
          share.include_everything &&
          share.role === 'editor' &&
          share.viewer_id === workspace.user.id
      )
      .map((share) => ({ page_id: page.id, role: share.role }))
  );
  if (!direct.length && !grants.length) return {};

  const spaceRoles = await getUserSpaceGroupRoles(
    workspace.id,
    workspace.user.id,
    trx,
    true
  );
  if (!extractNodeRole(mapNode(space), workspace.user.id, spaceRoles))
    return {};

  const memberships = grants.length
    ? await trx
        .selectFrom('workspace_group_members')
        .select('group_id')
        .where('workspace_id', '=', workspace.id)
        .where('user_id', '=', workspace.user.id)
        .where('group_id', 'in', [
          ...new Set(grants.map(({ groupId }) => groupId)),
        ])
        .where('created_at', '<=', deletion.deleted_at)
        .forShare()
        .execute()
    : [];
  const groups = new Set(memberships.map(({ group_id }) => group_id));
  return getPageRoles([
    ...direct,
    ...grants.filter(({ groupId }) => groups.has(groupId)),
  ]);
};

export const editDeletedDocument = (
  workspace: WorkspaceContext,
  mutation: UpdateDocumentMutationData
) =>
  writeHeld(workspace, mutation.documentId, async (held) => {
    const { trx, deletion, node, tree } = held;
    const model = getNodeModel(node.type);
    if (!model.documentSchema) return MutationStatus.NOT_FOUND;
    const user = { ...held.workspace.user, workspaceId: workspace.id };
    const context = { user, node: mapNode(node), tree: tree.map(mapNode) };
    if (!model.canUpdateDocument(context)) {
      const retainedRoles = await readRetainedPageRoles(held);
      if (
        !model.canUpdateDocument({
          ...context,
          user: {
            ...user,
            groupRoles: { ...user.groupRoles, ...retainedRoles },
          },
        })
      )
        return MutationStatus.FORBIDDEN;
    }
    // Two of the same can have waited for each other.
    const known = await trx
      .selectFrom('document_updates')
      .select('id')
      .where('id', '=', mutation.updateId)
      .executeTakeFirst();
    if (known) return MutationStatus.OK;

    const document = await trx
      .selectFrom('documents')
      .select('revision')
      .where('id', '=', node.id)
      .executeTakeFirst();
    const updates = await trx
      .selectFrom('document_updates')
      .select('data')
      .where('document_id', '=', node.id)
      .execute();
    const ydoc = new YDoc(null, node.id);
    for (const { data } of updates) ydoc.applyUpdate(data);
    const edit = applyDocumentEdit(ydoc, mutation, model.documentSchema);
    if ('refused' in edit) return edit.refused;
    await persistDocumentEdit(trx, {
      workspace,
      mutation,
      edit,
      rootId: deletion.node_id,
      revision: document?.revision,
    });
    return MutationStatus.OK;
  });

/** The updates of what is in the trash belong to its deletion. */
export const persistHeldUpdate = async (
  trx: Trx,
  {
    id,
    workspace_id,
    deletion_id,
  }: Pick<SelectDeletedNode, 'id' | 'workspace_id' | 'deletion_id'>,
  attributes: NodeAttributes,
  update: { id: string; data: Uint8Array; date: Date; userId: string }
) => {
  const { revision } = await trx
    .insertInto('node_updates')
    .returning('revision')
    .values({
      id: update.id,
      node_id: id,
      root_id: deletion_id,
      workspace_id,
      data: update.data,
      created_at: update.date,
      created_by: update.userId,
    })
    .executeTakeFirstOrThrow();
  await trx
    .updateTable('deleted_nodes')
    .set({
      attributes: JSON.stringify(attributes),
      updated_at: update.date,
      updated_by: update.userId,
      revision,
    })
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
};

export const editDeletedNode = (
  workspace: WorkspaceContext,
  mutation: UpdateNodeMutationData
) =>
  writeHeld(workspace, mutation.nodeId, async (held) => {
    const { trx, deletion, node, tree } = held;
    const updates = await fetchNodeUpdates(node.id, trx);
    if (updates.some(({ id }) => id === mutation.updateId))
      return MutationStatus.OK;
    const edit = await applyNodeEdit(
      held.workspace,
      node,
      tree,
      new YDoc(updates.map(({ data }) => data)),
      mutation,
      true
    );
    if (
      edit === 'refused' ||
      edit === 'moved' ||
      !(await hasAllowedCollaborators(
        trx,
        workspace.id,
        node.attributes,
        edit.attributes
      ))
    )
      return MutationStatus.FORBIDDEN;
    if (!(await edit.isCurrent(trx)))
      return MutationStatus.INTERNAL_SERVER_ERROR;
    await persistHeldUpdate(
      trx,
      { ...node, deletion_id: deletion.node_id },
      edit.attributes,
      {
        id: mutation.updateId,
        data: edit.update,
        date: new Date(mutation.createdAt),
        userId: workspace.user.id,
      }
    );
    return MutationStatus.OK;
  });

/** Something new in what was deleted goes the same way, to come back with it. */
export const createInDeletedNode = async (
  workspace: WorkspaceContext,
  mutation: CreateNodeMutationData,
  parentId: string,
  ydoc: YDoc
): Promise<MutationStatus | null> => {
  let rootId: string | undefined;
  const status = await writeHeld(workspace, parentId, async (held) => {
    const { trx, deletion, tree, node: parent } = held;
    const { user } = held.workspace;
    // The same creation can have been carried out before the deletion.
    const known = await trx
      .selectFrom('nodes')
      .select('id')
      .where('id', '=', mutation.nodeId)
      .unionAll(
        trx
          .selectFrom('deleted_nodes')
          .select('id')
          .where('id', '=', mutation.nodeId)
      )
      .executeTakeFirst();
    if (known) return MutationStatus.OK;

    let attributes = ydoc.getObject<NodeAttributes>();
    const model = getNodeModel(attributes.type);
    const context: CanCreateNodeContext = {
      user: { ...user, workspaceId: workspace.id },
      tree: tree.map(mapNode),
      attributes,
    };
    if (
      !model.canCreate(context) ||
      !(await canNameDatabase(held.workspace, null, attributes)) ||
      !(await hasAllowedCollaborators(trx, workspace.id, null, attributes))
    )
      return MutationStatus.FORBIDDEN;
    const late = await adaptLateAttributes(null, attributes, tree);
    if (late.attributes !== attributes) {
      ydoc.update(model.attributesSchema, late.attributes);
      attributes = ydoc.getObject<NodeAttributes>();
    }
    if (!(await late.isCurrent(trx)))
      return MutationStatus.INTERNAL_SERVER_ERROR;

    const row = {
      workspace_id: workspace.id,
      created_at: new Date(mutation.createdAt),
      created_by: user.id,
    };
    const { revision } = await trx
      .insertInto('node_updates')
      .returning('revision')
      .values({
        ...row,
        id: mutation.updateId,
        node_id: mutation.nodeId,
        root_id: deletion.node_id,
        data: ydoc.getState(),
      })
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('deleted_nodes')
      .values({
        ...row,
        id: mutation.nodeId,
        deletion_id: deletion.node_id,
        root_id: parent.root_id,
        revision,
        attributes: JSON.stringify(attributes),
      })
      .execute();
    // The device that made it still shows it, and is told that it is gone.
    await trx
      .insertInto('node_tombstones')
      .values({
        id: mutation.nodeId,
        root_id: parent.root_id,
        workspace_id: workspace.id,
        node_revision: revision,
        deleted_at: deletion.deleted_at,
        deleted_by: deletion.deleted_by,
      })
      .execute();
    rootId = parent.root_id;
    return MutationStatus.CREATED;
  });
  if (rootId)
    eventBus.publish({
      type: 'node.deleted',
      nodeId: mutation.nodeId,
      rootId,
      workspaceId: workspace.id,
    });
  return status;
};

/** The path of a file in the trash, for who was still sending it. */
export const readDeletedFilePath = (
  workspace: WorkspaceContext,
  fileId: string
) =>
  database.transaction().execute(async (trx) => {
    const deletion = await findDeletion(fileId, workspace.id, trx);
    if (!deletion || deletion.restored_at || deletion.purging_at) return null;
    const held = await readHeldNode(trx, workspace, deletion, fileId);
    return held && held.node.type === 'file'
      ? { tree: held.tree, groupRoles: held.workspace.user.groupRoles }
      : null;
  });

/** A file that was deleted while it was being sent. All of it is here now. */
export const setDeletedFileReady = async (
  trx: Trx,
  workspaceId: string,
  fileId: string,
  userId: string
): Promise<boolean> => {
  const held = await lockDeletedFile(trx, workspaceId, fileId);
  if (!held) return false;
  const updates = await fetchNodeUpdates(fileId, trx);
  const ydoc = new YDoc(updates.map(({ data }) => data));
  const attributes = ydoc.getObject<NodeAttributes>();
  if (attributes.type !== 'file') return false;
  if (attributes.status === FileStatus.Ready) return true;
  const data = ydoc.update(getNodeModel('file').attributesSchema, {
    ...attributes,
    status: FileStatus.Ready,
  });
  if (!data) return false;
  await persistHeldUpdate(trx, held, ydoc.getObject<NodeAttributes>(), {
    id: generateId(IdType.Update),
    data,
    date: new Date(),
    userId,
  });
  return true;
};

/** Holds off who restores or removes a file, until the transaction ends. */
export const lockDeletedFile = async (
  trx: Trx,
  workspaceId: string,
  fileId: string
): Promise<SelectDeletedNode | null> => {
  const found = await findDeletion(fileId, workspaceId, trx);
  if (!found) return null;
  await waitForSpaceMoves(trx, found.root_id);
  const deletion = await lockDeletion(trx, found.node_id);
  if (!deletion || deletion.purging_at) return null;
  const held = await trx
    .selectFrom('deleted_nodes')
    .selectAll()
    .where('id', '=', fileId)
    .where('deletion_id', '=', deletion.node_id)
    .executeTakeFirst();
  return held ?? null;
};
