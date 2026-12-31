import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  type HistoryBodyResponse,
  type HistoryResponse,
} from '@colanode/core';
import {
  readBodyChanges,
  readChangeHistory,
  restoreBodyChanges,
} from '@colanode/server/lib/change-history';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,30}$/);
const revision = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine((value) => value.length < 19 || value <= '9223372036854775807');
const range = z.union([
  z.object({ from: revision, to: revision }).strict(),
  z.object({ lostFrom: id, lostTo: id }).strict(),
]);
const params = z.object({ workspaceId: id, nodeId: id });

const unavailable = {
  code: ApiErrorCode.NotFound,
  message: 'History is unavailable.',
};

/** What was changed in a page or row, for whoever can edit it. */
export const changeHistoryRoutes: FastifyPluginCallbackZod = (app, _, done) => {
  app.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });

  app.get(
    '/:nodeId',
    {
      schema: {
        params,
        querystring: z
          .object({
            before: z
              .string()
              .regex(/^[A-Za-z0-9:._-]{1,100}$/)
              .optional(),
          })
          .strict(),
      },
    },
    async (request, reply) => {
      const history: HistoryResponse | null = await readChangeHistory(
        request.workspace,
        request.params.nodeId,
        request.query.before
      );
      return history ?? reply.code(404).send(unavailable);
    }
  );

  app.get(
    '/:nodeId/body',
    { schema: { params, querystring: range } },
    async (request, reply) => {
      const changes = await readBodyChanges(
        request.workspace,
        request.params.nodeId,
        request.query
      );
      if (!changes) return reply.code(404).send(unavailable);
      return { changes } satisfies HistoryBodyResponse;
    }
  );

  app.post(
    '/:nodeId/body/restore',
    { schema: { params, body: range } },
    async (request, reply) => {
      const result = await restoreBodyChanges(
        request.workspace,
        request.params.nodeId,
        request.body
      );
      if (result === 'locked')
        return reply.code(409).send({
          code: ApiErrorCode.Forbidden,
          message: 'This page is locked. Unlock it first.',
        });
      if (!result) return reply.code(404).send(unavailable);
      return { success: true };
    }
  );
  done();
};
