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
  publishDevicesSignedOut,
  verifyOtpCode,
  withVerifiedEmail,
} from '@colanode/server/lib/accounts';
import {
  holdActiveProvider,
  requiresProvider,
} from '@colanode/server/lib/sign-in-provider/settings';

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
      const verified = await verifyOtpCode(input.id, input.otp);

      if (!verified) {
        return reply.code(400).send({
          code: ApiErrorCode.AccountOtpInvalid,
          message: 'Invalid or expired code. Please request a new code.',
        });
      }

      const { accountId } = verified;
      const password = await generatePasswordHash(input.password);
      const removedDevices = await database
        .transaction()
        .execute(async (tx) => {
          const manual = (await readAccountVerificationMode(tx)) === 'manual';
          const account = await tx
            .selectFrom('accounts')
            .selectAll()
            .where('id', '=', accountId)
            .where('status', '!=', AccountStatus.Suspended)
            .$if(manual, (q) => q.where('status', '!=', AccountStatus.Pending))
            .forUpdate()
            .executeTakeFirst();
          if (
            !account ||
            (await requiresProvider(account, await holdActiveProvider(tx), tx))
          )
            return null;
          await tx
            .updateTable('accounts')
            .set({
              password,
              attributes: withVerifiedEmail(account),
              ...(manual ? {} : { status: AccountStatus.Active }),
              updated_at: new Date(),
            })
            .where('id', '=', accountId)
            .execute();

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

      publishDevicesSignedOut(accountId, removedDevices);

      const output: EmailPasswordResetCompleteOutput = {
        success: true,
      };

      return output;
    },
  });

  done();
};
