import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  nodeArchiveInputSchema,
  nodeArchivePreviewSchema,
  nodeArchiveResultSchema,
} from '@colanode/core';
import {
  applyNodeArchive,
  previewNodeArchive,
} from '@colanode/server/lib/node-archives';
import { NotionRepairError } from '@colanode/server/lib/notion-repair-context';

const config = { deferWorkspaceGroupRoles: true };
const params = z.object({ workspaceId: z.string() });
const errors = {
  401: apiErrorOutputSchema,
  403: apiErrorOutputSchema,
  409: apiErrorOutputSchema,
};

export const nodeArchiveRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  instance.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof NotionRepairError)) throw error;
    return reply.code(error.status).send({
      code:
        error.status === 403 ? ApiErrorCode.Forbidden : ApiErrorCode.BadRequest,
      message:
        error.status === 403
          ? 'Only people who manage the Space can archive or restore this.'
          : error.message,
    });
  });
  instance.post(
    '/preview',
    {
      config,
      schema: {
        params,
        body: nodeArchiveInputSchema.pick({ nodeId: true }),
        response: { 200: nodeArchivePreviewSchema, ...errors },
      },
    },
    ({ workspace, account, body }) =>
      previewNodeArchive(workspace.id, account, body.nodeId)
  );
  instance.post(
    '/apply',
    {
      config,
      schema: {
        params,
        body: nodeArchiveInputSchema,
        response: { 200: nodeArchiveResultSchema, ...errors },
      },
    },
    ({ workspace, account, body }) =>
      applyNodeArchive(workspace.id, account, body)
  );
  done();
};
