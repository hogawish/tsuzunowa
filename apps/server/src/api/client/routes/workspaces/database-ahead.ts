import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  databaseAheadInputSchema,
  databaseAheadOutputSchema,
  apiErrorOutputSchema,
} from '@colanode/core';
import { readDatabaseAhead } from '@colanode/server/lib/database-ahead';

export const databaseAheadRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.post(
    '/database-ahead',
    {
      onRequest: async (_request, reply) => {
        reply.header('Cache-Control', 'private, no-store');
      },
      schema: {
        body: databaseAheadInputSchema,
        response: {
          200: databaseAheadOutputSchema,
          403: apiErrorOutputSchema,
        },
      },
    },
    (request) => readDatabaseAhead(request.workspace, request.body)
  );
  done();
};
