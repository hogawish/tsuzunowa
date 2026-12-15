import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  nodeCatchUpInputSchema,
  nodeCatchUpOutputSchema,
  apiErrorOutputSchema,
} from '@colanode/core';
import { readNodeCatchUp } from '@colanode/server/lib/nodes';

export const nodeCatchUpRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.post(
    '/node-catch-up',
    {
      onRequest: async (_request, reply) => {
        reply.header('Cache-Control', 'private, no-store');
      },
      schema: {
        body: nodeCatchUpInputSchema,
        response: {
          200: nodeCatchUpOutputSchema,
          403: apiErrorOutputSchema,
        },
      },
    },
    async (request) => {
      const updates = await readNodeCatchUp(
        request.workspace,
        request.body.nodes
      );
      return { updates };
    }
  );
  done();
};
