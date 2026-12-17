import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  notionLinkedRepairApplySchema,
  notionLinkedRepairInputSchema,
  notionLinkedRepairResultSchema,
} from '@colanode/core';
import {
  LinkedRepairError,
  runLinkedRepair,
} from '@colanode/server/lib/notion-linked-repair';

const repairResponse = {
  200: notionLinkedRepairResultSchema,
  401: apiErrorOutputSchema,
  403: apiErrorOutputSchema,
  409: apiErrorOutputSchema,
};
const routeConfig = { deferWorkspaceGroupRoles: true };
const params = z.object({ workspaceId: z.string() });
const denied = (error: LinkedRepairError) => ({
  code: error.status === 403 ? ApiErrorCode.Forbidden : ApiErrorCode.BadRequest,
  message: error.message,
});

export const notionRepairRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  instance.post(
    '/linked-view/preview',
    {
      config: routeConfig,
      schema: {
        params,
        body: notionLinkedRepairInputSchema,
        response: repairResponse,
      },
    },
    async (request, reply) => {
      try {
        return await runLinkedRepair(
          request.workspace.id,
          request.account,
          request.body
        );
      } catch (error) {
        if (error instanceof LinkedRepairError)
          return reply.code(error.status).send(denied(error));
        throw error;
      }
    }
  );
  instance.post(
    '/linked-view/apply',
    {
      config: routeConfig,
      schema: {
        params,
        body: notionLinkedRepairApplySchema,
        response: repairResponse,
      },
    },
    async (request, reply) => {
      try {
        return await runLinkedRepair(
          request.workspace.id,
          request.account,
          request.body.candidate,
          request.body.approval
        );
      } catch (error) {
        if (error instanceof LinkedRepairError)
          return reply.code(error.status).send(denied(error));
        throw error;
      }
    }
  );
  done();
};
