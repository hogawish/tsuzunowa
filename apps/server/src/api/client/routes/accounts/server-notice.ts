import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { ApiErrorCode, serverNoticeSchema } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';

export const serverNoticeRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.patch(
    '/',
    {
      schema: {
        body: z.strictObject({
          message: serverNoticeSchema.shape.message,
          tone: serverNoticeSchema.shape.tone,
          expectedVersion: serverNoticeSchema.shape.version,
        }),
      },
    },
    async (request, reply) => {
      const { message, tone, expectedVersion } = request.body;
      const result = await database.transaction().execute(async (tx) => {
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return 'denied' as const;
        const current = await tx
          .selectFrom('server_notice')
          .select(['message', 'tone', 'version'])
          .where('id', '=', 1)
          .forUpdate()
          .executeTakeFirstOrThrow();
        if (current.version !== expectedVersion) return 'stale' as const;
        if (current.message === message && current.tone === tone)
          return current;
        return tx
          .updateTable('server_notice')
          .set({ message, tone, version: current.version + 1 })
          .where('id', '=', 1)
          .returning(['message', 'tone', 'version'])
          .executeTakeFirstOrThrow();
      });
      if (result === 'denied')
        return reply.code(403).send({
          code: ApiErrorCode.Forbidden,
          message: 'Server operator access is required.',
        });
      if (result === 'stale')
        return reply.code(409).send({
          code: ApiErrorCode.Unknown,
          message: 'The notice changed. Review it and save again.',
        });
      return result;
    }
  );
  done();
};
