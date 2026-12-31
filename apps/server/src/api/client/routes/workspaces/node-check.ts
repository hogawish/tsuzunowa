import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  nodeCheckInputSchema,
  nodeCheckOutputSchema,
} from '@colanode/core';
import { checkNodes } from '@colanode/server/lib/node-check';

export const nodeCheckRoute: FastifyPluginCallbackZod = (instance, _, done) => {
  instance.post(
    '/node-check',
    {
      onRequest: async (_request, reply) => {
        reply.header('Cache-Control', 'private, no-store');
      },
      schema: {
        body: nodeCheckInputSchema,
        response: {
          200: nodeCheckOutputSchema,
          403: apiErrorOutputSchema,
        },
      },
    },
    async (request, reply) =>
      (await checkNodes(request.workspace, request.body)) ??
      reply.code(403).send({
        code: ApiErrorCode.Forbidden,
        message: 'This space is not shared with you.',
      })
  );
  done();
};
