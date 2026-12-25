import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  AccountStatus,
  ApiErrorCode,
  apiErrorOutputSchema,
  emailPasswordResetCompleteInputSchema,
  EmailPasswordResetCompleteOutput,
  emailPasswordResetCompleteOutputSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import {
  generatePasswordHash,
  verifyOtpCode,
} from '@colanode/server/lib/accounts';
import { readAccountVerificationMode } from '@colanode/server/lib/account-verification';

export const emailPasswordResetCompleteRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.route({
    method: 'POST',
    url: '/email/password-reset/complete',
    schema: {
      body: emailPasswordResetCompleteInputSchema,
      response: {
        200: emailPasswordResetCompleteOutputSchema,
        400: apiErrorOutputSchema,
        401: apiErrorOutputSchema,
        429: apiErrorOutputSchema,
      },
    },
    handler: async (request, reply) => {
      const input = request.body;
      const accountId = await verifyOtpCode(input.id, input.otp);

      if (!accountId) {
        return reply.code(400).send({
          code: ApiErrorCode.AccountOtpInvalid,
          message: 'Invalid or expired code. Please request a new code.',
        });
      }

      const password = await generatePasswordHash(input.password);
      const updatedAccount = await database
        .transaction()
        .execute(async (tx) => {
          const manual = (await readAccountVerificationMode(tx)) === 'manual';
          return tx
            .updateTable('accounts')
            .returningAll()
            .set({
              password,
              ...(manual ? {} : { status: AccountStatus.Active }),
              updated_at: new Date(),
            })
            .where('id', '=', accountId)
            .where('status', '!=', AccountStatus.Suspended)
            .$if(manual, (q) => q.where('status', '!=', AccountStatus.Pending))
            .executeTakeFirst();
        });

      if (!updatedAccount) {
        return reply.code(400).send({
          code: ApiErrorCode.AccountOtpInvalid,
          message: 'Invalid or expired code. Please request a new code.',
        });
      }

      // automatically logout all devices
      await database
        .deleteFrom('devices')
        .where('account_id', '=', accountId)
        .execute();

      const output: EmailPasswordResetCompleteOutput = {
        success: true,
      };

      return output;
    },
  });

  done();
};
