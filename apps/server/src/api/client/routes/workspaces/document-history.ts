import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { ApiErrorCode } from '@colanode/core';
import { readDocumentHistory } from '@colanode/server/lib/document-history';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,30}$/);
const revision = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine((value) => value.length < 19 || value <= '9223372036854775807');
const version = z.union([revision, z.literal('current')]);
const querystring = z.union([
  z.object({ from: version, to: version }).strict(),
  z.object({ before: revision.optional() }).strict(),
]);

export const documentHistoryRoutes: FastifyPluginCallbackZod = (
  app,
  _,
  done
) => {
  app.get(
    '/:nodeId',
    {
      schema: {
        params: z.object({ workspaceId: id, nodeId: id }),
        querystring,
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const history = await readDocumentHistory(
        request.workspace,
        request.params.nodeId,
        request.query
      );
      if (history) return history;
      return reply.code(404).send({
        code: ApiErrorCode.NotFound,
        message: 'Document history is unavailable.',
      });
    }
  );
  done();
};
