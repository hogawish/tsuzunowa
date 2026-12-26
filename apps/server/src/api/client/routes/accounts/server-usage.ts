import type { FastifyReply } from 'fastify';
import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { ApiErrorCode, usageRangeSchema } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';
import {
  readUsageOverview,
  readUsageSeries,
} from '@colanode/server/lib/usage/report';

const isOperator = (accountId: string) =>
  database
    .transaction()
    .execute((tx) => canDelegateManagement(tx, accountId, null));

const deny = (reply: FastifyReply) =>
  reply.code(403).send({
    code: ApiErrorCode.Forbidden,
    message: 'Server operator access is required.',
  });

export const serverUsageRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', async (_, reply) => {
    reply.header('Cache-Control', 'private, no-store');
  });
  instance.get('/', async (request, reply) =>
    (await isOperator(request.account.id))
      ? readUsageOverview(database)
      : deny(reply)
  );
  instance.get(
    '/series',
    {
      schema: {
        querystring: z
          .strictObject({
            range: usageRangeSchema,
            workspaceId: z.string().min(1).max(30).optional(),
            spaceId: z.string().min(1).max(30).optional(),
          })
          .refine((query) => !query.spaceId || query.workspaceId, {
            error: 'A Space needs its Workspace.',
          }),
      },
    },
    async (request, reply) =>
      (await isOperator(request.account.id))
        ? readUsageSeries(database, request.query, request.account.id)
        : deny(reply)
  );
  done();
};
