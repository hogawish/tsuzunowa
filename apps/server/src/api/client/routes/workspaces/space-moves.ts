import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  spaceMoveApplySchema,
  spaceMoveInputSchema,
  spaceMovePreviewSchema,
  spaceMoveResultSchema,
} from '@colanode/core';
import { NotionRepairError } from '@colanode/server/lib/notion-repair-context';
import {
  applySpaceMove,
  previewSpaceMove,
} from '@colanode/server/lib/space-move';

const config = { deferWorkspaceGroupRoles: true };
const params = z.object({ workspaceId: z.string() });
const errors = {
  401: apiErrorOutputSchema,
  403: apiErrorOutputSchema,
  409: apiErrorOutputSchema,
};

export const spaceMoveRoutes: FastifyPluginCallbackZod = (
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
          ? 'Only people who manage the Space can move this. To move it to another Space, you need to manage both.'
          : error.message,
    });
  });
  instance.post(
    '/preview',
    {
      config,
      schema: {
        params,
        body: spaceMoveInputSchema,
        response: { 200: spaceMovePreviewSchema, ...errors },
      },
    },
    (request) =>
      previewSpaceMove(request.workspace.id, request.account, request.body)
  );
  instance.post(
    '/apply',
    {
      config,
      schema: {
        params,
        body: spaceMoveApplySchema,
        response: { 200: spaceMoveResultSchema, ...errors },
      },
    },
    ({ workspace, account, body }) =>
      applySpaceMove(
        workspace.id,
        account,
        body.candidate,
        body.shares,
        body.approval
      )
  );
  done();
};
