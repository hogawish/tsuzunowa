import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  AccountStatus,
  ApiErrorCode,
  apiErrorOutputSchema,
  emailVerifyInputSchema,
  loginOutputSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import {
  accountSuspendedError,
  buildLoginSuccessOutput,
  providerRequiredError,
  verifyOtpCode,
  withVerifiedEmail,
} from '@colanode/server/lib/accounts';
import { readAccountVerificationMode } from '@colanode/server/lib/account-verification';
import {
  holdActiveProvider,
  requiresProvider,
} from '@colanode/server/lib/sign-in-provider/settings';

export const emailVerifyRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.route({
    method: 'POST',
    url: '/email/verify',
    schema: {
      body: emailVerifyInputSchema,
      response: {
        200: loginOutputSchema,
        400: apiErrorOutputSchema,
        404: apiErrorOutputSchema,
        429: apiErrorOutputSchema,
      },
    },
    handler: async (request, reply) => {
      if ((await readAccountVerificationMode()) === 'manual') {
        return reply.code(400).send({
          code: ApiErrorCode.AccountPendingVerification,
          message: 'Manual account approval is required.',
        });
      }
      const input = request.body;
      const verified = await verifyOtpCode(input.id, input.otp);

      if (!verified) {
        return reply.code(400).send({
          code: ApiErrorCode.AccountOtpInvalid,
          message:
            'Invalid or expired OTP code. Please request a new OTP code.',
        });
      }

      const result = await database.transaction().execute(async (tx) => {
        if ((await readAccountVerificationMode(tx)) === 'manual')
          return { manual: true } as const;
        const current = await tx
          .selectFrom('accounts')
          .selectAll()
          .where('id', '=', verified.accountId)
          .forUpdate()
          .executeTakeFirst();
        // The code confirms what was entered when it was requested. An account
        // that is already active keeps its password and name.
        if (!current || current.status === AccountStatus.Active)
          return { manual: false, account: current } as const;
        if (current.status === AccountStatus.Suspended)
          return { manual: false, suspended: true } as const;
        if (await requiresProvider(current, await holdActiveProvider(tx), tx))
          return { manual: false, elsewhere: true } as const;
        const account = await tx
          .updateTable('accounts')
          .returningAll()
          .set({
            ...verified.registration,
            status: AccountStatus.Active,
            attributes: withVerifiedEmail(current),
            updated_at: new Date(),
          })
          .where('id', '=', current.id)
          .executeTakeFirst();
        return { manual: false, account } as const;
      });
      if (result.manual)
        return reply.code(400).send({
          code: ApiErrorCode.AccountPendingVerification,
          message: 'Manual account approval is required.',
        });
      if (result.suspended) return reply.code(400).send(accountSuspendedError);
      if (result.elsewhere) return reply.code(400).send(providerRequiredError);
      const account = result.account;
      if (!account) {
        return reply.code(404).send({
          code: ApiErrorCode.AccountNotFound,
          message: 'Account not found.',
        });
      }

      const output = await buildLoginSuccessOutput(account, request.client, {
        method: 'email-code',
      });
      if (!output)
        return reply.code(400).send({
          code: ApiErrorCode.AccountPendingVerification,
          message:
            'Account is not verified yet. Contact your administrator to verify your account.',
        });
      return output;
    },
  });

  done();
};
