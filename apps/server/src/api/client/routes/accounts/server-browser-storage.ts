import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  browserStoragePolicySchema,
  serverBrowserStorageSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';

const isWithinMaximum = (amount: {
  default: number | null;
  max: number | null;
}) =>
  amount.default === null ||
  amount.max === null ||
  amount.default <= amount.max;

export const serverBrowserStorageRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.patch(
    '/',
    {
      schema: {
        body: z.strictObject({
          policy: browserStoragePolicySchema.refine(
            ({ text, files }) =>
              isWithinMaximum(text) && isWithinMaximum(files),
            'A default cannot be larger than its maximum.'
          ),
          expectedVersion: serverBrowserStorageSchema.shape.version,
        }),
      },
    },
    async (request, reply) => {
      const { policy, expectedVersion } = request.body;
      const result = await database.transaction().execute(async (tx) => {
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return 'denied' as const;
        const current = await tx
          .selectFrom('server_browser_storage')
          .select('version')
          .where('id', '=', 1)
          .forUpdate()
          .executeTakeFirstOrThrow();
        if (current.version !== expectedVersion) return 'stale' as const;
        const version = current.version + 1;
        await tx
          .updateTable('server_browser_storage')
          .set({ policy: JSON.stringify(policy), version })
          .where('id', '=', 1)
          .execute();
        return { ...policy, version };
      });
      if (result === 'denied')
        return reply.code(403).send({
          code: ApiErrorCode.Forbidden,
          message: 'Server operator access is required.',
        });
      if (result === 'stale')
        return reply.code(409).send({
          code: ApiErrorCode.Unknown,
          message: 'These settings changed. Review them and save again.',
        });
      return result;
    }
  );
  done();
};
