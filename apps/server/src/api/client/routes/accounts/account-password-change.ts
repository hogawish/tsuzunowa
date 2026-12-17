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
} from '@colanode/server/lib/accounts';
import { isPasswordChangeRateLimited } from '@colanode/server/lib/rate-limits';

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
      const { id } = request.account;
      if (await isPasswordChangeRateLimited(id)) {
        return reply.code(429).send({
          code: ApiErrorCode.TooManyRequests,
          message: 'Too many password change attempts. Please try again later.',
        });
      }

      const account = await database
        .selectFrom('accounts')
        .select('password')
        .where('id', '=', id)
        .where('status', '=', AccountStatus.Active)
        .executeTakeFirst();
      if (!account) {
        return reply.code(403).send({
          code: ApiErrorCode.Forbidden,
          message: 'Only active accounts can change their password.',
        });
      }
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
      const updated = await database
        .updateTable('accounts')
        .set({ password, updated_at: new Date() })
        .where('id', '=', id)
        .where('status', '=', AccountStatus.Active)
        .where('password', '=', account.password)
        .returning('id')
        .executeTakeFirst();
      if (!updated) {
        return reply.code(409).send({
          code: ApiErrorCode.CurrentPasswordIncorrect,
          message:
            'Your account changed while saving. Enter your current password and try again.',
        });
      }

      return reply.code(204).send(undefined);
    },
  });

  done();
};
