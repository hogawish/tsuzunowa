import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  apiErrorOutputSchema,
  fileAheadInputSchema,
  fileAheadOutputSchema,
  filePositionOutputSchema,
} from '@colanode/core';
import {
  readFilePosition,
  readFilesAhead,
} from '@colanode/server/lib/file-ahead';

export const fileAheadRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', async (_request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
  });
  instance.get(
    '/file-position',
    {
      schema: {
        response: { 200: filePositionOutputSchema, 403: apiErrorOutputSchema },
      },
    },
    async () => ({ revision: await readFilePosition() })
  );
  instance.post(
    '/file-ahead',
    {
      schema: {
        body: fileAheadInputSchema,
        response: { 200: fileAheadOutputSchema, 403: apiErrorOutputSchema },
      },
    },
    (request) => readFilesAhead(request.workspace, request.body)
  );
  done();
};
