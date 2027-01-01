import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  AccountStatus,
  ApiErrorCode,
  accountPasswordChangeInputSchema,
  apiErrorOutputSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import {
  generatePasswordHash,
  verifyPassword,
  providerRequiredError,
} from '@colanode/server/lib/accounts';
import { eventBus } from '@colanode/server/lib/event-bus';
import { isPasswordChangeRateLimited } from '@colanode/server/lib/rate-limits';
import {
  readActiveProvider,
  requiresProvider,
} from '@colanode/server/lib/sign-in-provider/settings';

export const accountPasswordChangeRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.route({
    method: 'PATCH',
    url: '/me/password',
    schema: {
      body: accountPasswordChangeInputSchema,
      response: {
        204: z.undefined(),
        400: apiErrorOutputSchema,
        401: apiErrorOutputSchema,
        403: apiErrorOutputSchema,
        409: apiErrorOutputSchema,
        429: apiErrorOutputSchema,
      },
    },
    handler: async (request, reply) => {
      const { id, deviceId } = request.account;
      if (await isPasswordChangeRateLimited(id)) {
        return reply.code(429).send({
          code: ApiErrorCode.TooManyRequests,
          message: 'Too many password change attempts. Please try again later.',
        });
      }

      const account = await database
        .selectFrom('accounts')
        .select(['id', 'email', 'password'])
        .where('id', '=', id)
        .where('status', '=', AccountStatus.Active)
        .executeTakeFirst();
      if (!account) {
        return reply.code(403).send({
          code: ApiErrorCode.Forbidden,
          message: 'Only active accounts can change their password.',
        });
      }
      if (await requiresProvider(account, await readActiveProvider()))
        return reply.code(403).send(providerRequiredError);
      if (account.password === null) {
        return reply.code(403).send({
          code: ApiErrorCode.PasswordNotSet,
          message: 'This account does not have a Tsuzunowa password.',
        });
      }

      const { currentPassword, newPassword } = request.body;
      if (!(await verifyPassword(currentPassword, account.password))) {
        return reply.code(400).send({
          code: ApiErrorCode.CurrentPasswordIncorrect,
          message: 'The current password is incorrect.',
        });
      }

      const password = await generatePasswordHash(newPassword);
      const result = await database.transaction().execute(async (trx) => {
        const current = await trx
          .selectFrom('accounts')
          .where('id', '=', id)
          .where('status', '=', AccountStatus.Active)
          .where('password', '=', account.password)
          .select('id')
          .forUpdate()
          .executeTakeFirst();
        if (!current) return { type: 'conflict' } as const;

        const device = await trx
          .selectFrom('devices')
          .where('account_id', '=', id)
          .where('id', '=', deviceId)
          .select('id')
          .forShare()
          .executeTakeFirst();
        if (!device) return { type: 'session-expired' } as const;

        await trx
          .updateTable('accounts')
          .where('id', '=', id)
          .set({ password, updated_at: new Date() })
          .execute();
        const removedDevices = await trx
          .deleteFrom('devices')
          .where('account_id', '=', id)
          .where('id', '!=', deviceId)
          .returning('id')
          .execute();
        return { type: 'changed', removedDevices } as const;
      });

      if (result.type === 'session-expired') {
        return reply.code(401).send({
          code: ApiErrorCode.SessionExpired,
          message: 'Your session expired. Sign in again.',
        });
      }
      if (result.type === 'conflict') {
        return reply.code(409).send({
          code: ApiErrorCode.CurrentPasswordIncorrect,
          message:
            'Your account changed while saving. Enter your current password and try again.',
        });
      }

      for (const removed of result.removedDevices) {
        eventBus.publish({
          type: 'device.deleted',
          accountId: id,
          deviceId: removed.id,
          reason: 'password-change',
        });
      }
      return reply.code(204).send(undefined);
    },
  });

  done();
};
