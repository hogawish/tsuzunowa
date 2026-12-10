import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { AccountStatus, ApiErrorCode } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { accountIdSchema } from '@colanode/server/lib/config/administration';
import {
  canManageWorkspaceCreation,
  readWorkspaceCreationGrant,
  setWorkspaceCreationGrant,
} from '@colanode/server/lib/creation-policy';

export const workspaceCreationGrantRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('preHandler', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!(await canManageWorkspaceCreation(request.account.id))) {
      return reply.code(403).send({
        code: ApiErrorCode.Forbidden,
        message: 'Server operator access is required.',
      });
    }
  });

  instance.post(
    '/lookup',
    { schema: { body: z.strictObject({ email: z.email().max(256) }) } },
    async (request, reply) => {
      const account = await database
        .selectFrom('accounts')
        .select(['id', 'name', 'email', 'status'])
        .where('email', '=', request.body.email.toLowerCase())
        .executeTakeFirst();
      if (!account) {
        return reply.code(404).send({
          code: ApiErrorCode.AccountNotFound,
          message: 'Account not found.',
        });
      }
      return {
        accountId: account.id,
        name: account.name,
        email: account.email,
        active: account.status === AccountStatus.Active,
        ...(await readWorkspaceCreationGrant(account.id)),
      };
    }
  );

  instance.put(
    '/:accountId',
    {
      schema: {
        params: z.object({ accountId: accountIdSchema }),
        body: z.strictObject({ allowed: z.boolean() }),
      },
    },
    async (request, reply) => {
      const { accountId } = request.params;
      const result = await setWorkspaceCreationGrant(
        request.account.id,
        accountId,
        request.body.allowed
      );
      if (result.type === 'missing') {
        return reply.code(404).send({
          code: ApiErrorCode.AccountNotFound,
          message: 'Account not found.',
        });
      }
      if (result.type === 'inactive') {
        return reply.code(409).send({
          code: ApiErrorCode.Forbidden,
          message: 'The account must be active to receive this permission.',
        });
      }
      return { accountId, ...result.grant };
    }
  );

  done();
};
