import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  hasNodeRole,
  ApiErrorCode,
  extractNodeRole,
  FileStatus,
  richTextContentSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canReadChatNode } from '@colanode/server/lib/chat-policy';
import { fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import { canReadExportTree } from '@colanode/server/lib/page-export';
import {
  canViewFolderSharedPage,
  readPageSharingTree,
} from '@colanode/server/lib/page-share-folder-scope';
import { isSharedFileBlock } from '@colanode/server/lib/page-shares';
import { setFileHeaders } from '@colanode/server/lib/storage/file-response';
import { sendReadFailure } from '@colanode/server/lib/storage/read-failure';
import { readStoredFile } from '@colanode/server/lib/storage/stored-files';
import {
  getFileTrafficSpace,
  setHttpTrafficTarget,
} from '@colanode/server/lib/usage/traffic';

export const fileDownloadRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.route({
    method: 'GET',
    url: '/:fileId',
    schema: {
      params: z.object({
        fileId: z.string(),
        workspaceId: z.string(),
      }),
    },
    handler: async (request, reply) => {
      const fileId = request.params.fileId;

      if (!(await canReadChatNode(request.workspace.id, fileId))) {
        return reply.code(404).send({
          code: ApiErrorCode.FileNotFound,
          message: 'File not found.',
        });
      }
      const tree = await fetchNodeTree(fileId);
      const fileNode = tree.at(-1);
      if (fileNode?.workspace_id !== request.workspace.id) {
        return reply.code(400).send({
          code: ApiErrorCode.FileNotFound,
          message: 'File not found.',
        });
      }

      const nodes = tree.map((node) => mapNode(node));
      const file = nodes[nodes.length - 1]!;
      if (!file || file.id !== fileId) {
        return reply.code(400).send({
          code: ApiErrorCode.FileNotFound,
          message: 'File not found.',
        });
      }

      if (file.type !== 'file') {
        return reply.code(400).send({
          code: ApiErrorCode.FileNotFound,
          message: 'This node is not a file.',
        });
      }

      if (file.status !== FileStatus.Ready) {
        return reply.code(400).send({
          code: ApiErrorCode.FileNotReady,
          message: 'File is not ready to be downloaded.',
        });
      }

      const role = extractNodeRole(
        nodes,
        request.workspace.user.id,
        request.workspace.user.groupRoles
      );
      const allowedBySpace = role !== null && hasNodeRole(role, 'viewer');
      let allowedByPage = false;
      const parent = nodes.at(-2);
      const allowedByLegacyPage = !allowedBySpace && (parent?.type === 'page' || parent?.type === 'record') &&
        await canReadExportTree(nodes.slice(0,-1),request.workspace.user.id);
      const folderPageTree =
        !allowedBySpace && !allowedByLegacyPage && parent?.type === 'page'
          ? await readPageSharingTree(request.workspace.id, parent.id)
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
          request.workspace.user.id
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
          .where('workspace_id', '=', request.workspace.id)
          .executeTakeFirst();
        const content = richTextContentSchema.safeParse(document?.content);
        allowedByPage =
          (parent.type === 'record' &&
            parent.coverFileId === fileId &&
            file.type === 'file' &&
            file.subtype === 'image') ||
          (content.success &&
            isSharedFileBlock(content.data, parent.id, fileId));
      }
      if (!allowedBySpace && !allowedByPage) {
        return reply.code(403).send({
          code: ApiErrorCode.FileNoAccess,
          message: 'You do not have access to this file.',
        });
      }

      const upload = await database
        .selectFrom('uploads')
        .selectAll()
        .where('file_id', '=', fileId)
        .executeTakeFirst();

      if (!upload || !upload.uploaded_at) {
        return reply.code(400).send({
          code: ApiErrorCode.FileUploadNotFound,
          message: 'File upload not found.',
        });
      }

      try {
        const { stream, contentType } = await readStoredFile(upload);
        if (request.usageTraffic) {
          setHttpTrafficTarget(request, getFileTrafficSpace(tree, fileId));
        }

        // File storage does not keep a type; the upload does.
        setFileHeaders(reply, {
          name: file.name,
          type: contentType || upload.mime_type,
        });

        if (allowedByPage) reply.header('Cache-Control', 'private, no-store');
        return reply.send(stream);
      } catch (error) {
        return sendReadFailure(request, reply, error, {
          code: ApiErrorCode.FileNotFound,
          message: 'File not found.',
        });
      }
    },
  });

  done();
};
