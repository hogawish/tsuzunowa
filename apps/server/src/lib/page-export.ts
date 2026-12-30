import {
  extractNodeRole,
  FileStatus,
  hasNodeRole,
  richTextContentSchema,
  TRANSFER_ORIGIN_KEY,
  type Node,
  type PageExportChild,
  type PageExportSnapshot,
  type PageExportTransfer,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canReadChatNode } from '@colanode/server/lib/chat-policy';
import { getUserSpaceGroupRoles } from '@colanode/server/lib/groups';
import { fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import {
  canViewSharedPage,
  isSharedFileBlock,
} from '@colanode/server/lib/page-shares';
import {
  answerRollups,
  readResults,
} from '@colanode/server/lib/record-results';

const kinds = new Set(['page', 'folder', 'database', 'record']);

// Match page sharing, including a page's database and its own records. A folder
// is not a page-share inheritance bridge; links never grant source access.
export const canReadExportTree = async (
  tree: Node[],
  userId: string
): Promise<boolean> => {
  const node = tree.at(-1);
  if (!node || !kinds.has(node.type)) return false;
  if (
    node.type === 'record' &&
    (tree.at(-2)?.type !== 'database' || node.databaseId !== tree.at(-2)?.id)
  )
    return false;
  const user = await database
    .selectFrom('users')
    .select('workspace_id')
    .where('id', '=', userId)
    .executeTakeFirst();
  const groupRoles = user
    ? await getUserSpaceGroupRoles(user.workspace_id, userId)
    : {};
  const role = extractNodeRole(tree, userId, groupRoles);
  if (role && hasNodeRole(role, 'viewer')) return true;
  if (node.type === 'page') return canViewSharedPage(tree, userId);
  if (node.type === 'database' && tree.at(-2)?.type === 'page')
    return canViewSharedPage(tree.slice(0, -1), userId);
  if (
    node.type === 'record' &&
    tree.at(-2)?.type === 'database' &&
    node.databaseId === tree.at(-2)?.id &&
    tree.at(-3)?.type === 'page'
  )
    return canViewSharedPage(tree.slice(0, -2), userId);
  return false;
};

/** Whether this person can read a node, looked up by its id alone. */
export const canReadExportNode = async (
  workspaceId: string,
  userId: string,
  nodeId: string
): Promise<boolean> => {
  if (!(await canReadChatNode(workspaceId, nodeId))) return false;
  const rows = await fetchNodeTree(nodeId);
  return (
    rows.at(-1)?.id === nodeId &&
    rows.every((row) => row.workspace_id === workspaceId) &&
    canReadExportTree(rows.map(mapNode), userId)
  );
};

const readTransfer = async (
  workspaceId: string,
  node: Node,
  files: Node[],
  bodyFiles: PageExportSnapshot['files']
): Promise<PageExportTransfer> => {
  const inBody = new Set(bodyFiles.map((file) => file.id));
  const coverFileId = node.type === 'record' ? node.coverFileId : undefined;
  const transfer: PageExportTransfer = {
    createdAt: node.createdAt,
    updatedAt: node.updatedAt ?? null,
    files: files.flatMap((file) =>
      file.type === 'file' &&
      file.status === FileStatus.Ready &&
      (node.type === 'folder' ||
        inBody.has(file.id) ||
        (file.id === coverFileId && file.subtype === 'image'))
        ? [
            {
              id: file.id,
              name: file.name,
              subtype: file.subtype,
              mimeType: file.mimeType,
              size: file.size,
            },
          ]
        : []
    ),
  };
  const originId = node.metadata?.[TRANSFER_ORIGIN_KEY];
  if (originId) transfer.originId = originId;
  if ('avatar' in node && node.avatar) transfer.avatar = node.avatar;
  if (coverFileId) transfer.coverFileId = coverFileId;
  if ((node.type === 'page' || node.type === 'database') && node.locked)
    transfer.locked = true;
  if (node.type === 'database') {
    const rows = await database
      .selectFrom('nodes')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .where('parent_id', '=', node.id)
      .where('type', '=', 'database_view')
      .orderBy('id', 'asc')
      .execute();
    transfer.views = rows.flatMap(({ id, attributes }) =>
      attributes.type === 'database_view' ? [{ ...attributes, id }] : []
    );
  }
  return transfer;
};

export const readPageExport = async (
  workspaceId: string,
  userId: string,
  nodeId: string,
  offset: number
): Promise<PageExportSnapshot | null> => {
  if (!(await canReadChatNode(workspaceId, nodeId))) return null;
  const rows = await fetchNodeTree(nodeId);
  if (
    rows.at(-1)?.id !== nodeId ||
    rows.some((row) => row.workspace_id !== workspaceId)
  )
    return null;
  const tree = rows.map(mapNode);
  const node = tree.at(-1)!;
  if (!(await canReadExportTree(tree, userId)) || !('name' in node))
    return null;
  const [document, childRows, fileRows] = await Promise.all([
    database
      .selectFrom('documents')
      .select('content')
      .where('id', '=', nodeId)
      .where('workspace_id', '=', workspaceId)
      .executeTakeFirst(),
    database
      .selectFrom('nodes')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .where('parent_id', '=', nodeId)
      .where('type', 'in', ['page', 'folder', 'database', 'record'])
      .orderBy('id', 'asc')
      .offset(offset)
      .limit(200)
      .execute(),
    database
      .selectFrom('nodes')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .where('parent_id', '=', nodeId)
      .where('type', '=', 'file')
      .execute(),
  ]);
  const parsed = richTextContentSchema.safeParse(document?.content);
  const content = parsed.success ? parsed.data : null;
  const space = tree[0]?.type === 'space' ? tree[0] : null;
  const children: PageExportChild[] = [];
  for (const row of childRows) {
    const child = mapNode(row);
    if (!('name' in child)) continue;
    // Reject malformed record ownership as well as inaccessible descendants.
    if (
      child.type === 'record' &&
      (node.type !== 'database' || child.databaseId !== nodeId)
    )
      continue;
    if (await canReadExportTree([...tree, child], userId)) {
      const index = space?.children?.[child.id]?.index;
      children.push({
        id: child.id,
        name: child.name ?? 'Untitled',
        kind: child.type as PageExportChild['kind'],
        ...(index && { index }),
      });
    }
  }
  const files: PageExportSnapshot['files'] = [];
  const fileNodes = fileRows.map(mapNode);
  for (const file of fileNodes) {
    if (
      file.type === 'file' &&
      file.status === FileStatus.Ready &&
      content &&
      isSharedFileBlock(content, nodeId, file.id)
    ) {
      files.push({
        id: file.id,
        name: file.name,
        subtype: file.subtype,
        mimeType: file.mimeType,
      });
    }
  }
  const parent = tree.at(-2);
  const holder =
    node.type === 'database'
      ? node
      : node.type === 'record' && parent?.type === 'database'
        ? parent
        : null;
  const read =
    holder &&
    (await readResults(
      database,
      holder,
      node.type === 'record' ? [node] : [],
      (id) => canReadExportNode(workspaceId, userId, id)
    ));
  return {
    id: nodeId,
    name: node.name ?? 'Untitled',
    kind: node.type as PageExportSnapshot['kind'],
    content,
    files,
    children,
    nextOffset: childRows.length === 200 ? offset + 200 : null,
    ...(offset === 0 && {
      transfer: await readTransfer(workspaceId, node, fileNodes, files),
    }),
    ...(node.type === 'database' && {
      fields: read!.fields,
      nameField: node.nameField?.name ?? 'Name',
    }),
    ...(node.type === 'record' && {
      values: node.fields,
      ...(read && { rollups: answerRollups(read, node.id) }),
      metadata: {
        createdAt: node.createdAt,
        updatedAt: node.updatedAt,
        createdBy: node.createdBy,
        updatedBy: node.updatedBy,
      },
    }),
  };
};
