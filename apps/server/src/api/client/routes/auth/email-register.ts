import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  AccountStatus,
  generateId,
  IdType,
  ApiErrorCode,
  apiErrorOutputSchema,
  loginOutputSchema,
  emailRegisterInputSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import {
  buildLoginSuccessOutput,
  buildLoginVerifyOutput,
  generatePasswordHash,
  providerRequiredError,
  publishMemberNameUpdates,
  syncAccountMemberNames,
} from '@colanode/server/lib/accounts';
import { readAccountVerificationMode } from '@colanode/server/lib/account-verification';
import { config } from '@colanode/server/lib/config';
import { eventBus } from '@colanode/server/lib/event-bus';
import { isRegisterRateLimited } from '@colanode/server/lib/rate-limits';
import {
  isAddressRequired,
  readActiveProvider,
} from '@colanode/server/lib/sign-in-provider/settings';

export const emailRegisterRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.route({
    method: 'POST',
    url: '/email/register',
    schema: {
      body: emailRegisterInputSchema,
      response: {
        200: loginOutputSchema,
        400: apiErrorOutputSchema,
        429: apiErrorOutputSchema,
      },
    },
    handler: async (request, reply) => {
      const input = request.body;
      const email = input.email.toLowerCase();

      const isEmailRateLimited = await isRegisterRateLimited(email);
      if (isEmailRateLimited) {
        return reply.code(429).send({
          code: ApiErrorCode.TooManyRequests,
          message: 'Too many authentication attempts. Please try again later.',
        });
      }

      if (isAddressRequired(await readActiveProvider(), email))
        return reply.code(400).send(providerRequiredError);

      const password = await generatePasswordHash(input.password);
      const result = await database.transaction().execute(async (tx) => {
        const mode = await readAccountVerificationMode(tx);
        const status =
          mode === 'automatic'
            ? AccountStatus.Active
            : AccountStatus.Unverified;
        const created = await tx
          .insertInto('accounts')
          .values({
            id: generateId(IdType.Account),
            name: input.name,
            email: email,
            password: password,
            status: status,
            created_at: new Date(),
          })
          .onConflict((oc) => oc.column('email').doNothing())
          .returningAll()
          .executeTakeFirst();
        if (created)
          return { account: created, users: [], claimed: false, mode };

        // An invited account is handed over once the emailed code is entered.
        // Until then nothing changes, so the invited person can still register.
        if (mode !== 'manual' && config.email.enabled) {
          const invited = await tx
            .selectFrom('accounts')
            .selectAll()
            .where('email', '=', email)
            .where('status', '=', AccountStatus.Pending)
            .executeTakeFirst();
          return invited ? { invited } : null;
        }

        const claimed = await tx
          .updateTable('accounts')
          .set({
            password,
            name: input.name,
            updated_at: new Date(),
            status,
          })
          .where('email', '=', email)
          .where('status', '=', AccountStatus.Pending)
          .returningAll()
          .executeTakeFirst();
        if (!claimed) return null;
        const users =
          claimed.status === AccountStatus.Active
            ? await syncAccountMemberNames(tx, claimed)
            : [];
        return { account: claimed, users, claimed: true, mode };
      });
      if (!result) {
        return reply.code(400).send({
          code: ApiErrorCode.EmailAlreadyExists,
          message: 'Email already exists. Login or use another email.',
        });
      }
      if (result.invited) {
        return await buildLoginVerifyOutput(result.invited, {
          password,
          name: input.name,
        });
      }
      const account = result.account;
      if (result.claimed && account.status === AccountStatus.Active) {
        eventBus.publish({ type: 'account.updated', accountId: account.id });
        publishMemberNameUpdates(account.id, result.users);
      }

      if (account.status === AccountStatus.Unverified) {
        if (result.mode === 'email') {
          const output = await buildLoginVerifyOutput(account, {
            password,
            name: input.name,
          });
          return output;
        }

        return reply.code(400).send({
          code: ApiErrorCode.AccountPendingVerification,
          message:
            'Account is not verified yet. Contact your administrator to verify your account.',
        });
      }

      const output = await buildLoginSuccessOutput(account, request.client, {
        method: 'password',
        expectedPassword: password,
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
