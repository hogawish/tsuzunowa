import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  nodeStatesInputSchema,
  nodeStatesOutputSchema,
  apiErrorOutputSchema,
} from '@colanode/core';
import { readNodeStates } from '@colanode/server/lib/nodes';

export const nodeStatesRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.post(
    '/node-states',
    {
      onRequest: async (_request, reply) => {
        reply.header('Cache-Control', 'private, no-store');
      },
      schema: {
        body: nodeStatesInputSchema,
        response: {
          200: nodeStatesOutputSchema,
          403: apiErrorOutputSchema,
        },
      },
    },
    async (request) => {
      const states = await readNodeStates(request.workspace, request.body.ids);
      return { states };
    }
  );
  done();
};
