import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { ApiErrorCode, fileReadPurposeSchema } from '@colanode/core';
import { authorizeFileRead } from '@colanode/server/lib/file-downloads';
import { setFileHeaders } from '@colanode/server/lib/storage/file-response';
import { sendReadFailure } from '@colanode/server/lib/storage/read-failure';
import { readStoredFile } from '@colanode/server/lib/storage/stored-files';
import {
  getFileTrafficSpace,
  setHttpTrafficTarget,
} from '@colanode/server/lib/usage/traffic';

import {
  findVisibleFile,
  stillVisibleThroughPartialSync,
} from './visible-file';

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
      querystring: z.object({
        // Older apps say nothing, and a newer one may say something unknown.
        purpose: fileReadPurposeSchema.catch('view'),
      }),
    },
    handler: async (request, reply) => {
      const { fileId } = request.params;
      const file = await findVisibleFile(request.workspace, fileId);
      if ('error' in file) return reply.code(file.status).send(file.error);
      const { name, rows, tree, upload, allowedByPage, partial } = file;

      try {
        const access = await authorizeFileRead(
          { tree, upload, reader: request.workspace.user },
          request.query.purpose
        );
        const { stream, contentType } = await readStoredFile(upload, access);
        if (
          !(await stillVisibleThroughPartialSync(request.workspace, partial))
        ) {
          stream.destroy();
          return reply.code(404).send({
            code: ApiErrorCode.FileNotFound,
            message: 'File not found.',
          });
        }
        if (request.usageTraffic) {
          setHttpTrafficTarget(request, getFileTrafficSpace(rows, fileId));
        }

        // File storage does not keep a type; the upload does.
        setFileHeaders(reply, {
          name,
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
