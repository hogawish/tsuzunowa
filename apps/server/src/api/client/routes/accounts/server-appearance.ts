import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { ApiErrorCode, serverAppearanceSchema } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';

export const serverAppearanceRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.patch(
    '/',
    {
      schema: {
        body: z.strictObject({
          theme: serverAppearanceSchema.shape.theme,
          expectedVersion: serverAppearanceSchema.shape.version,
        }),
      },
    },
    async (request, reply) => {
      const { theme, expectedVersion } = request.body;
      const result = await database.transaction().execute(async (tx) => {
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return 'denied' as const;
        const current = await tx
          .selectFrom('server_appearance')
          .select(['theme', 'version'])
          .where('id', '=', 1)
          .forUpdate()
          .executeTakeFirstOrThrow();
        if (current.version !== expectedVersion) return 'stale' as const;
        if (current.theme === theme) return current;
        return tx
          .updateTable('server_appearance')
          .set({ theme, version: current.version + 1 })
          .where('id', '=', 1)
          .returning(['theme', 'version'])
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
          message: 'The default theme changed. Review it and choose again.',
        });
      return result;
    }
  );
  done();
};
