import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  extractNodeRole,
  fileDownloadPermissionOutputSchema,
  spaceDownloadLimitsOutputSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canDownloadFile } from '@colanode/server/lib/file-downloads';
import { mapNode } from '@colanode/server/lib/nodes';

import {
  findVisibleFile,
  stillVisibleThroughPartialSync,
} from './visible-file';

/**
 * What an app shows is based on these. The file itself is refused by its own
 * route, whatever an app shows.
 */
export const fileDownloadPermissionRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
  });

  instance.get(
    '/download-limits',
    { schema: { response: { 200: spaceDownloadLimitsOutputSchema } } },
    async ({ workspace }) => {
      const rows = await database
        .selectFrom('nodes')
        .innerJoin(
          'space_download_limits as limit',
          'limit.space_id',
          'nodes.id'
        )
        .selectAll('nodes')
        .select('limit.downloads')
        .where('nodes.workspace_id', '=', workspace.id)
        .execute();
      const { id, groupRoles } = workspace.user;
      return {
        spaces: rows
          .filter((row) => extractNodeRole(mapNode(row), id, groupRoles))
          .map((row) => ({ spaceId: row.id, downloads: row.downloads })),
      };
    }
  );

  instance.get(
    '/:fileId/download-permission',
    {
      schema: {
        params: z.object({ fileId: z.string(), workspaceId: z.string() }),
        response: {
          200: fileDownloadPermissionOutputSchema,
          400: apiErrorOutputSchema,
          403: apiErrorOutputSchema,
          404: apiErrorOutputSchema,
        },
      },
    },
    async (request, reply) => {
      const { workspace, params } = request;
      const file = await findVisibleFile(workspace, params.fileId);
      if ('error' in file)
        return reply.code(file.status as 400 | 403 | 404).send(file.error);
      const { tree, upload, partial } = file;
      const canDownload = await canDownloadFile({
        tree,
        upload,
        reader: workspace.user,
      });
      if (!(await stillVisibleThroughPartialSync(workspace, partial))) {
        return reply.code(404).send({
          code: ApiErrorCode.FileNotFound,
          message: 'File not found.',
        });
      }
      return { canDownload };
    }
  );

  done();
};
