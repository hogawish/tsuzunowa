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
import { readAccountVerificationMode } from '@colanode/server/lib/account-verification';
import {
  generatePasswordHash,
  verifyOtpCode,
} from '@colanode/server/lib/accounts';
import { eventBus } from '@colanode/server/lib/event-bus';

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
      const removedDevices = await database
        .transaction()
        .execute(async (tx) => {
          const manual = (await readAccountVerificationMode(tx)) === 'manual';
          const updated = await tx
            .updateTable('accounts')
            .returning('id')
            .set({
              password,
              ...(manual ? {} : { status: AccountStatus.Active }),
              updated_at: new Date(),
            })
            .where('id', '=', accountId)
            .$if(manual, (q) => q.where('status', '!=', AccountStatus.Pending))
            .executeTakeFirst();
          if (!updated) return null;

          // Sign out every device together with the password change.
          return tx
            .deleteFrom('devices')
            .where('account_id', '=', accountId)
            .returning('id')
            .execute();
        });

      if (!removedDevices) {
        return reply.code(400).send({
          code: ApiErrorCode.AccountOtpInvalid,
          message: 'Invalid or expired code. Please request a new code.',
        });
      }

      for (const device of removedDevices) {
        eventBus.publish({
          type: 'device.deleted',
          accountId,
          deviceId: device.id,
          reason: 'password-change',
        });
      }

      const output: EmailPasswordResetCompleteOutput = {
        success: true,
      };

      return output;
    },
  });

  done();
};
