import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  listPartialSyncRoots,
  readPartialSync,
  searchPartialSyncTitles,
} from '@colanode/server/lib/partial-sync';

const revision = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => value.length < 19 || value <= '9223372036854775807');
const generation = z.string().regex(/^[0-9a-f]{64}$/);

export const partialSyncRoute: FastifyPluginCallbackZod = (app, _, done) => {
  app.get('/partial-sync/v1/roots', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return { roots: await listPartialSyncRoots(request.workspace) };
  });

  app.post(
    '/partial-sync/v1/search',
    {
      schema: {
        body: z.object({
          rootId: z.string().min(1).max(30),
          query: z
            .string()
            .trim()
            .min(1)
            .max(120)
            .refine((value) => value.isWellFormed() && !value.includes('\0')),
        }),
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return {
        results: await searchPartialSyncTitles(
          request.workspace,
          request.body.rootId,
          request.body.query
        ),
      };
    }
  );

  app.post(
    '/partial-sync/v1',
    {
      onRequest: async (_request, reply) => {
        reply.header('Cache-Control', 'private, no-store');
      },
      schema: {
        body: z.object({
          rootId: z.string().min(1).max(30),
          stream: z.enum(['nodes', 'documents']),
          generation: generation.optional(),
          after: revision.optional(),
        }),
      },
    },
    async (request) => readPartialSync(request.workspace, request.body)
  );
  done();
};
