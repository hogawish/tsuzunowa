import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  workspaceRootHeaderIdSchema,
  workspaceRootHeadersSchema,
} from '@colanode/core';
import { readWorkspaceRootHeaders } from '@colanode/server/lib/browse';

export const workspaceRootHeadersRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.get(
    '/root-headers',
    {
      config: { deferWorkspaceGroupRoles: true },
      onRequest: async (_request, reply) => {
        reply.header('Cache-Control', 'private, no-store');
      },
      schema: {
        params: z.object({ workspaceId: workspaceRootHeaderIdSchema }),
        querystring: z.object({
          cursor: workspaceRootHeaderIdSchema.optional(),
        }),
        response: {
          200: workspaceRootHeadersSchema,
          403: apiErrorOutputSchema,
          503: apiErrorOutputSchema,
        },
      },
    },
    async (request, reply) => {
      try {
        const headers = await readWorkspaceRootHeaders(
          request.workspace,
          request.query.cursor
        );
        if (headers) return headers;
        return reply.code(403).send({
          code: ApiErrorCode.WorkspaceNoAccess,
          message: 'You do not have access to this workspace.',
        });
      } catch (error) {
        if (
          error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === '57014'
        ) {
          return reply.code(503).send({
            code: ApiErrorCode.Unknown,
            message: 'The root headers request timed out. Please try again.',
          });
        }
        throw error;
      }
    }
  );
  done();
};
