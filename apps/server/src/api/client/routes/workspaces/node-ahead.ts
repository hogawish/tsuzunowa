import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  apiErrorOutputSchema,
  nodeAheadInputSchema,
  nodeAheadOutputSchema,
} from '@colanode/core';
import { readNodeAhead } from '@colanode/server/lib/node-ahead';

export const nodeAheadRoute: FastifyPluginCallbackZod = (instance, _, done) => {
  instance.post(
    '/node-ahead',
    {
      onRequest: async (_request, reply) => {
        reply.header('Cache-Control', 'private, no-store');
      },
      schema: {
        body: nodeAheadInputSchema,
        response: {
          200: nodeAheadOutputSchema,
          403: apiErrorOutputSchema,
        },
      },
    },
    (request) => readNodeAhead(request.workspace, request.body)
  );
  done();
};
