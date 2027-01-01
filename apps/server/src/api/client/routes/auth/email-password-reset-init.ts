import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import ms from 'ms';

import {
  AccountStatus,
  generateId,
  IdType,
  ApiErrorCode,
  EmailPasswordResetInitOutput,
  apiErrorOutputSchema,
  emailPasswordResetInitOutputSchema,
  emailPasswordResetInitInputSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { readAccountVerificationMode } from '@colanode/server/lib/account-verification';
import { providerRequiredError } from '@colanode/server/lib/accounts';
import { config } from '@colanode/server/lib/config';
import { generateOtpCode, saveOtp } from '@colanode/server/lib/otps';
import { isPasswordResetRateLimited } from '@colanode/server/lib/rate-limits';
import {
  isAddressRequired,
  readActiveProvider,
  requiresProvider,
} from '@colanode/server/lib/sign-in-provider/settings';
import { jobService } from '@colanode/server/services/job-service';
import {
  AccountPasswordResetOtpAttributes,
  Otp,
} from '@colanode/server/types/otps';

export const emailPasswordResetInitRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.route({
    method: 'POST',
    url: '/email/password-reset/init',
    schema: {
      body: emailPasswordResetInitInputSchema,
      response: {
        200: emailPasswordResetInitOutputSchema,
        400: apiErrorOutputSchema,
        429: apiErrorOutputSchema,
      },
    },
    handler: async (request, reply) => {
      const input = request.body;
      const email = input.email.toLowerCase();

      const isEmailRateLimited = await isPasswordResetRateLimited(email);
      if (isEmailRateLimited) {
        return reply.code(429).send({
          code: ApiErrorCode.TooManyRequests,
          message: 'Too many authentication attempts. Please try again later.',
        });
      }

      const provider = await readActiveProvider();
      if (isAddressRequired(provider, email))
        return reply.code(400).send(providerRequiredError);

      const id = generateId(IdType.OtpCode);
      const expiresAt = new Date(
        Date.now() + ms(`${config.account.otpTimeout} seconds`)
      ).toISOString();
      const account = await database
        .selectFrom('accounts')
        .selectAll()
        .where('email', '=', email)
        .executeTakeFirst();

      // A code exists only when it can be delivered to the account's address.
      // The response is the same in every case.
      if (
        !config.email.enabled ||
        !account ||
        account.status === AccountStatus.Suspended ||
        ((await readAccountVerificationMode()) === 'manual' &&
          account.status === AccountStatus.Pending) ||
        (await requiresProvider(account, provider))
      ) {
        const output: EmailPasswordResetInitOutput = {
          id,
          expiresAt,
        };
        return output;
      }

      const otp: Otp<AccountPasswordResetOtpAttributes> = {
        id,
        expiresAt,
        otp: generateOtpCode(),
        attributes: {
          accountId: account.id,
        },
      };

      await saveOtp(id, otp);
      await jobService.addJob({
        type: 'email.password.reset.send',
        otpId: id,
      });

      const output: EmailPasswordResetInitOutput = {
        id,
        expiresAt,
      };

      return output;
    },
  });

  done();
};
