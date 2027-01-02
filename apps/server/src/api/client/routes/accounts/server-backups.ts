import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import { ApiErrorCode } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';
import { readBackupStatus } from '@colanode/server/lib/backup-status';

export const serverBackupRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.get('/', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const isOperator = await database
      .transaction()
      .execute((tx) => canDelegateManagement(tx, request.account.id, null));
    if (!isOperator)
      return reply.code(403).send({
        code: ApiErrorCode.Forbidden,
        message: 'Server operator access is required.',
      });
    return (
      (await readBackupStatus()) ??
      reply.code(404).send({
        code: ApiErrorCode.NotFound,
        message: 'This server was not told about a backup.',
      })
    );
  });
  done();
};
