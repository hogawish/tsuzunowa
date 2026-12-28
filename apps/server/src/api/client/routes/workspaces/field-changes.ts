import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  fieldChangeInputSchema,
  fieldChangePreviewSchema,
  fieldChangeStatusSchema,
} from '@colanode/core';
import {
  cancelFieldChange,
  previewFieldChange,
  readFieldChange,
  startFieldChange,
} from '@colanode/server/lib/field-changes';
import { NotionRepairError } from '@colanode/server/lib/notion-repair-context';

const config = { deferWorkspaceGroupRoles: true };
const params = z.object({ workspaceId: z.string() });
const errors = {
  401: apiErrorOutputSchema,
  403: apiErrorOutputSchema,
  409: apiErrorOutputSchema,
};
const database = fieldChangeInputSchema.pick({ databaseId: true });
const status = { 200: fieldChangeStatusSchema, ...errors };

export const fieldChangeRoutes: FastifyPluginCallbackZod = (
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
          ? 'Only people who can edit this database can change its columns.'
          : error.message,
    });
  });
  instance.post(
    '/preview',
    {
      config,
      schema: {
        params,
        body: fieldChangeInputSchema,
        response: { 200: fieldChangePreviewSchema, ...errors },
      },
    },
    ({ workspace, body }) =>
      previewFieldChange(workspace.id, workspace.user.id, body)
  );
  instance.post(
    '/start',
    {
      config,
      schema: { params, body: fieldChangeInputSchema, response: status },
    },
    ({ workspace, body }) =>
      startFieldChange(workspace.id, workspace.user.id, body)
  );
  instance.post(
    '/status',
    { config, schema: { params, body: database, response: status } },
    ({ workspace, body }) =>
      readFieldChange(workspace.id, workspace.user.id, body.databaseId)
  );
  instance.post(
    '/cancel',
    { config, schema: { params, body: database, response: status } },
    ({ workspace, body }) =>
      cancelFieldChange(workspace.id, workspace.user.id, body.databaseId)
  );
  done();
};
