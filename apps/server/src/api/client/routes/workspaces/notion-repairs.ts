import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  notionLinkedRepairApplySchema,
  notionLinkedRepairInputSchema,
  notionLinkedRepairResultSchema,
  notionRepairFollowupApplySchema,
  notionRepairFollowupInputSchema,
  notionRepairFollowupResultSchema,
} from '@colanode/core';
import {
  LinkedRepairError,
  runLinkedRepair,
} from '@colanode/server/lib/notion-linked-repair';
import { NotionRepairError } from '@colanode/server/lib/notion-repair-context';
import { runRepairFollowup } from '@colanode/server/lib/notion-repair-followup';
import { listMoveDestinations } from '@colanode/server/lib/notion-repair-parent';

const repairResponse = {
  200: notionLinkedRepairResultSchema,
  401: apiErrorOutputSchema,
  403: apiErrorOutputSchema,
  409: apiErrorOutputSchema,
};
const routeConfig = { deferWorkspaceGroupRoles: true };
const params = z.object({ workspaceId: z.string() });
const denied = (error: LinkedRepairError | NotionRepairError) => ({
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
  const followupResponse = {
    ...repairResponse,
    200: notionRepairFollowupResultSchema,
  };
  instance.get(
    '/followup/move-destinations',
    {
      config: routeConfig,
      schema: {
        params,
        querystring: z.object({
          nodeId: z.string().regex(/^[a-z0-9]{28}$/),
          parentId: z.string().regex(/^[a-z0-9]{28}$/),
          cursor: z
            .string()
            .regex(/^[a-z0-9]{28}$/)
            .optional(),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                kind: z.enum(['page', 'folder']),
                name: z.string().nullable(),
              })
            ),
            nextCursor: z.string().nullable(),
          }),
          403: apiErrorOutputSchema,
          409: apiErrorOutputSchema,
        },
      },
    },
    async (request, reply) => {
      try {
        const { nodeId, parentId, cursor } = request.query;
        return await listMoveDestinations(
          request.workspace.id,
          request.account,
          nodeId,
          parentId,
          cursor
        );
      } catch (error) {
        if (error instanceof NotionRepairError)
          return reply.code(error.status).send(denied(error));
        throw error;
      }
    }
  );
  instance.post(
    '/followup/preview',
    {
      config: routeConfig,
      schema: {
        params,
        body: notionRepairFollowupInputSchema,
        response: followupResponse,
      },
    },
    async (request, reply) => {
      try {
        return await runRepairFollowup(
          request.workspace.id,
          request.account,
          request.body
        );
      } catch (error) {
        if (error instanceof NotionRepairError)
          return reply.code(error.status).send(denied(error));
        throw error;
      }
    }
  );
  instance.post(
    '/followup/apply',
    {
      config: routeConfig,
      schema: {
        params,
        body: notionRepairFollowupApplySchema,
        response: followupResponse,
      },
    },
    async (request, reply) => {
      try {
        return await runRepairFollowup(
          request.workspace.id,
          request.account,
          request.body.candidate,
          request.body.approval
        );
      } catch (error) {
        if (error instanceof NotionRepairError)
          return reply.code(error.status).send(denied(error));
        throw error;
      }
    }
  );
  done();
};
