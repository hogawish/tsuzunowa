import {
  hasNodeRole,
  ApiErrorCode,
  extractNodeRole,
  FileStatus,
  richTextContentSchema,
  type Node,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { SelectNode, SelectUpload } from '@colanode/server/data/schema';
import { canReadChatNode } from '@colanode/server/lib/chat-policy';
import { config } from '@colanode/server/lib/config';
import { fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import { canReadExportTree } from '@colanode/server/lib/page-export';
import {
  canViewFolderSharedPage,
  readPageSharingTree,
} from '@colanode/server/lib/page-share-folder-scope';
import { isSharedFileBlock } from '@colanode/server/lib/page-shares';
import { getPartialSyncScope } from '@colanode/server/lib/partial-sync';
import type { WorkspaceContext } from '@colanode/server/types/api';

type VisibleFile =
  | {
      status: 200;
      name: string;
      rows: SelectNode[];
      tree: Node[];
      upload: SelectUpload;
      /** Seen through a shared page, and not through the space. */
      allowedByPage: boolean;
      partial?: { rootId: string; generation: string };
    }
  | { status: number; error: { code: ApiErrorCode; message: string } };

const refuse = (
  status: number,
  code: ApiErrorCode,
  message: string
): VisibleFile => ({ status, error: { code, message } });

const missingStatus = () => (config.partialPageSync ? 404 : 400);

export const stillVisibleThroughPartialSync = async (
  workspace: WorkspaceContext,
  partial: { rootId: string; generation: string } | undefined
) =>
  !partial ||
  (await getPartialSyncScope(workspace, partial.rootId))?.generation ===
    partial.generation;

/** Finds an uploaded file for somebody who can see it. */
export const findVisibleFile = async (
  workspace: WorkspaceContext,
  fileId: string
): Promise<VisibleFile> => {
  if (!(await canReadChatNode(workspace.id, fileId))) {
    return refuse(404, ApiErrorCode.FileNotFound, 'File not found.');
  }
  const tree = await fetchNodeTree(fileId);
  const fileNode = tree.at(-1);
  if (fileNode?.workspace_id !== workspace.id) {
    return refuse(
      missingStatus(),
      ApiErrorCode.FileNotFound,
      'File not found.'
    );
  }

  const nodes = tree.map((node) => mapNode(node));
  const file = nodes[nodes.length - 1]!;
  if (!file || file.id !== fileId) {
    return refuse(
      missingStatus(),
      ApiErrorCode.FileNotFound,
      'File not found.'
    );
  }

  if (file.type !== 'file') {
    return refuse(
      missingStatus(),
      ApiErrorCode.FileNotFound,
      config.partialPageSync ? 'File not found.' : 'This node is not a file.'
    );
  }

  if (!config.partialPageSync && file.status !== FileStatus.Ready) {
    return refuse(
      400,
      ApiErrorCode.FileNotReady,
      'File is not ready to be downloaded.'
    );
  }

  const role = extractNodeRole(
    nodes,
    workspace.user.id,
    workspace.user.groupRoles
  );
  const allowedBySpace = role !== null && hasNodeRole(role, 'viewer');
  let allowedByPage = false;
  const parent = nodes.at(-2);
  const allowedByLegacyPage =
    !allowedBySpace &&
    (parent?.type === 'page' || parent?.type === 'record') &&
    (await canReadExportTree(nodes.slice(0, -1), workspace.user.id));
  const folderPageTree =
    !allowedBySpace && !allowedByLegacyPage && parent?.type === 'page'
      ? await readPageSharingTree(workspace.id, parent.id)
      : [];
  const folderPage = folderPageTree.at(-1);
  const allowedByFolderPage =
    !allowedBySpace &&
    parent?.type === 'page' &&
    folderPage?.id === parent.id &&
    fileNode.parent_id === parent.id &&
    fileNode.root_id === folderPageTree[0]?.id &&
    file.parentId === parent.id &&
    (await canViewFolderSharedPage(
      folderPageTree.map(mapNode),
      workspace.user.id
    ));
  if (
    !allowedBySpace &&
    (parent?.type === 'page' || parent?.type === 'record') &&
    (allowedByLegacyPage || allowedByFolderPage)
  ) {
    const document = await database
      .selectFrom('documents')
      .select('content')
      .where('id', '=', parent.id)
      .where('workspace_id', '=', workspace.id)
      .executeTakeFirst();
    const content = richTextContentSchema.safeParse(document?.content);
    allowedByPage =
      (parent.type === 'record' &&
        parent.coverFileId === fileId &&
        file.type === 'file' &&
        file.subtype === 'image') ||
      (content.success && isSharedFileBlock(content.data, parent.id, fileId));
  }
  const scope =
    !allowedBySpace && !allowedByPage
      ? await getPartialSyncScope(workspace, fileNode.root_id)
      : null;
  const partial = scope?.nodes.some(
    ({ id, type }) => id === fileId && type === 'file'
  )
    ? { rootId: fileNode.root_id, generation: scope.generation }
    : undefined;
  if (!allowedBySpace && !allowedByPage && !partial) {
    if (config.partialPageSync)
      return refuse(404, ApiErrorCode.FileNotFound, 'File not found.');
    return refuse(
      403,
      ApiErrorCode.FileNoAccess,
      'You do not have access to this file.'
    );
  }

  if (file.status !== FileStatus.Ready) {
    return refuse(
      400,
      ApiErrorCode.FileNotReady,
      'File is not ready to be downloaded.'
    );
  }

  const upload = await database
    .selectFrom('uploads')
    .selectAll()
    .where('file_id', '=', fileId)
    .executeTakeFirst();

  if (!upload || !upload.uploaded_at) {
    return refuse(
      400,
      ApiErrorCode.FileUploadNotFound,
      'File upload not found.'
    );
  }

  return {
    status: 200,
    name: file.name,
    rows: tree,
    tree: nodes,
    upload,
    allowedByPage: allowedByPage || !!partial,
    partial,
  };
};
