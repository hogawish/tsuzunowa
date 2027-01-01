import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  AccountStatus,
  emailLoginInputSchema,
  ApiErrorCode,
  apiErrorOutputSchema,
  loginOutputSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import {
  accountSuspendedError,
  buildLoginSuccessOutput,
  buildLoginVerifyOutput,
  generatePasswordHash,
  providerRequiredError,
  verifyPassword,
} from '@colanode/server/lib/accounts';
import { readAccountVerificationMode } from '@colanode/server/lib/account-verification';
import {
  isLoginRateLimited,
  rememberLoginIp,
} from '@colanode/server/lib/rate-limits';
import {
  isAddressRequired,
  readActiveProvider,
  requiresProvider,
} from '@colanode/server/lib/sign-in-provider/settings';

export const emailLoginRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.route({
    method: 'POST',
    url: '/email/login',
    schema: {
      body: emailLoginInputSchema,
      response: {
        200: loginOutputSchema,
        400: apiErrorOutputSchema,
        429: apiErrorOutputSchema,
        401: apiErrorOutputSchema,
      },
    },
    handler: async (request, reply) => {
      const input = request.body;
      const email = input.email.toLowerCase();

      const isEmailRateLimited = await isLoginRateLimited(
        email,
        request.client.ip
      );
      if (isEmailRateLimited) {
        return reply.code(429).send({
          code: ApiErrorCode.TooManyRequests,
          message: 'Too many authentication attempts. Please try again later.',
        });
      }

      if (isAddressRequired(await readActiveProvider(), email))
        return reply.code(400).send(providerRequiredError);

      const account = await database
        .selectFrom('accounts')
        .where('email', '=', email)
        .selectAll()
        .executeTakeFirst();

      if (!account || !account.password) {
        return reply.code(400).send({
          code: ApiErrorCode.EmailOrPasswordIncorrect,
          message: 'Invalid email or password.',
        });
      }

      const mode = await readAccountVerificationMode();
      if (
        account.status !== AccountStatus.Suspended &&
        (account.status === AccountStatus.Unverified ||
          (mode === 'manual' && account.status !== AccountStatus.Active))
      ) {
        if (mode === 'email') {
          // Whoever receives the code confirms the password entered here, not
          // one entered earlier by somebody else.
          const output = await buildLoginVerifyOutput(account, {
            password: await generatePasswordHash(input.password),
          });
          return output;
        }

        return reply.code(400).send({
          code: ApiErrorCode.AccountPendingVerification,
          message:
            'Account is not verified yet. Contact your administrator to verify your account.',
        });
      }

      const passwordMatch = await verifyPassword(
        input.password,
        account.password
      );

      if (!passwordMatch) {
        return reply.code(400).send({
          code: ApiErrorCode.EmailOrPasswordIncorrect,
          message: 'Invalid email or password.',
        });
      }

      if (account.status === AccountStatus.Suspended) {
        return reply.code(400).send(accountSuspendedError);
      }

      if (await requiresProvider(account, await readActiveProvider()))
        return reply.code(400).send(providerRequiredError);

      const output = await buildLoginSuccessOutput(account, request.client, {
        method: 'password',
        expectedPassword: account.password,
      });
      if (!output) {
        return reply.code(400).send({
          code: ApiErrorCode.EmailOrPasswordIncorrect,
          message: 'Invalid email or password.',
        });
      }
      await rememberLoginIp(email, request.client.ip);
      return output;
    },
  });

  done();
};
