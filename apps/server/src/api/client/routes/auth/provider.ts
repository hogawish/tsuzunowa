import type { FastifyReply } from 'fastify';
import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  AccountStatus,
  ApiErrorCode,
  operatorLinkInputSchema,
  providerLinkInputSchema,
  providerLinkRequestInputSchema,
  type ProviderSignInOutput,
  providerStartQuerySchema,
  providerTicketInputSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import {
  accountSuspendedError,
  buildLoginSuccessOutput,
} from '@colanode/server/lib/accounts';
import { refusePasswordOrGoogle } from '@colanode/server/lib/reauthentication';
import {
  backTo,
  finishSignIn,
  keepFor,
  type Redirect,
  startSignIn,
  takeOnce,
  takeTicket,
  type Ticket,
} from '@colanode/server/lib/sign-in-provider/flow';
import {
  holdTicketProvider,
  isTrustedAddress,
  linkPerson,
  requestLink,
  resolvePerson,
} from '@colanode/server/lib/sign-in-provider/linking';
import { useOperatorLink } from '@colanode/server/lib/sign-in-provider/operator-link';
import {
  createSecret,
  hashSecret,
} from '@colanode/server/lib/sign-in-provider/secret';

const LINK_SECONDS = 10 * 60;

type WaitingLink = Pick<Ticket, 'person' | 'connection'> & {
  accountId: string;
};

const linkKey = (link: string) => `sign-in-provider:link:${hashSecret(link)}`;

const failed = (message: string) => ({
  code: ApiErrorCode.ProviderSignInFailed,
  message,
});
const expired = failed('This sign-in has expired. Please start again.');
const pending = {
  code: ApiErrorCode.AccountPendingVerification,
  message:
    'Account is not verified yet. Contact your administrator to verify your account.',
};

// The address holds a one-time code, which must not reach a cache or be named
// to the next site.
const redirect = (reply: FastifyReply, { location, cookie }: Redirect) => {
  reply.header('Cache-Control', 'no-store');
  reply.header('Referrer-Policy', 'no-referrer');
  if (cookie) reply.header('Set-Cookie', cookie);
  return reply.redirect(location, 302);
};

/** Signing in through the provider. All of it answers without a session. */
export const providerRoutes: FastifyPluginCallbackZod = (instance, _, done) => {
  instance.get(
    '/provider/start',
    { schema: { querystring: providerStartQuerySchema } },
    async (request, reply) =>
      redirect(
        reply,
        (await startSignIn(request.query)) ?? {
          location: backTo(request.query, { problem: 'unavailable' }),
        }
      )
  );

  instance.get('/provider/callback', async (request, reply) => {
    const at = request.url.indexOf('?');
    return redirect(
      reply,
      await finishSignIn({
        query: at < 0 ? '' : request.url.slice(at + 1),
        cookies: request.headers.cookie,
      })
    );
  });

  instance.post(
    '/provider/complete',
    { schema: { body: providerTicketInputSchema } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const ticket = await takeTicket(request.body, 'sign-in');
      if (!ticket) return reply.code(400).send(expired);
      const result = await resolvePerson(ticket);
      switch (result.type) {
        case 'account': {
          const output = await buildLoginSuccessOutput(
            result.account,
            request.client,
            { method: 'provider', connectionId: result.connectionId }
          );
          return output ?? reply.code(400).send(expired);
        }
        case 'confirm': {
          const link = createSecret();
          const waiting: WaitingLink = {
            accountId: result.account.id,
            person: ticket.person,
            connection: ticket.connection,
          };
          await keepFor(linkKey(link), waiting, LINK_SECONDS);
          return {
            type: 'link',
            link,
            email: result.account.email,
          } satisfies ProviderSignInOutput;
        }
        case 'pending':
          return reply.code(400).send(pending);
        case 'suspended':
          return reply.code(400).send(accountSuspendedError);
        case 'expired':
          return reply.code(400).send(expired);
        case 'ask-operator':
          return reply
            .code(400)
            .send(
              failed(
                'Your account here has to be connected by an administrator. They can see that you tried.'
              )
            );
        case 'not-allowed':
          return reply
            .code(400)
            .send(
              failed('You cannot use this server. Ask your administrator.')
            );
      }
    }
  );

  // The owner of an existing account confirms once with what they used so far.
  instance.post(
    '/provider/link',
    { schema: { body: providerLinkInputSchema } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { link, ...proof } = request.body;
      const key = linkKey(link);
      const stored = await redis.get(key);
      if (!stored) return reply.code(400).send(expired);
      const { accountId } = JSON.parse(stored) as WaitingLink;
      const refusal = await refusePasswordOrGoogle(accountId, proof);
      if (refusal) {
        const { status, ...error } = refusal;
        return reply.code(status).send(error);
      }
      // A wrong password can be corrected. Once it is right, this is used up.
      const waiting = await takeOnce<WaitingLink>(key);
      if (!waiting) return reply.code(400).send(expired);
      const linked = await database.transaction().execute(async (tx) => {
        const provider = await holdTicketProvider(tx, waiting);
        if (!provider) return null;
        const account = await tx
          .selectFrom('accounts')
          .selectAll()
          .where('id', '=', accountId)
          .where('status', '=', AccountStatus.Active)
          .forUpdate()
          .executeTakeFirst();
        if (!account) return null;
        const { connectionId } = provider;
        return (await linkPerson(tx, {
          accountId,
          person: waiting.person,
          connectionId,
          actorId: accountId,
        }))
          ? { account, connectionId }
          : null;
      });
      if (!linked) return reply.code(400).send(expired);
      const output = await buildLoginSuccessOutput(
        linked.account,
        request.client,
        { method: 'provider', connectionId: linked.connectionId }
      );
      return output ?? reply.code(400).send(expired);
    }
  );

  // They forgot what they used so far, or somebody else set the password.
  instance.post(
    '/provider/link/ask',
    { schema: { body: providerLinkRequestInputSchema } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const waiting = await takeOnce<WaitingLink>(linkKey(request.body.link));
      const asked =
        waiting &&
        (await database.transaction().execute(async (tx) => {
          const provider = await holdTicketProvider(tx, waiting);
          const { person } = waiting;
          if (!provider || !person.email) return false;
          await requestLink(tx, {
            ...person,
            email: person.email,
            trusted: isTrustedAddress(provider.settings, person),
            connectionId: provider.connectionId,
          });
          return true;
        }));
      return asked ? reply.code(204).send() : reply.code(400).send(expired);
    }
  );

  // For a server operator when the provider cannot be used. The link comes from
  // a command on the server itself.
  instance.post(
    '/operator-link',
    { schema: { body: operatorLinkInputSchema } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const used = await useOperatorLink(request.body.token);
      const output =
        used &&
        (await buildLoginSuccessOutput(used.account, request.client, {
          method: 'server-link',
          expiresAt: used.expiresAt,
        }));
      return (
        output ??
        reply.code(400).send({
          code: ApiErrorCode.SetupLinkInvalid,
          message:
            'This link has expired or been used. Create a new one on the server.',
        })
      );
    }
  );

  done();
};
