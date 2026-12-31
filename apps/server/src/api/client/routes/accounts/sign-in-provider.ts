import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  accountProofSchema,
  ApiErrorCode,
  type OwnProviderLink,
  providerActivationInputSchema,
  providerConfirmInputSchema,
  providerDisconnectInputSchema,
  providerPolicyInputSchema,
  providerPreviewInputSchema,
  providerRequestApprovalSchema,
  providerRequestDeclineSchema,
  providerTicketInputSchema,
  type SignInProviderOverview,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { publishDevicesSignedOut } from '@colanode/server/lib/accounts';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  createConfirmation,
  readReauthenticationMethods,
  refusePasswordOrGoogle,
  refuseReauthentication,
} from '@colanode/server/lib/reauthentication';
import { lockServerOperators } from '@colanode/server/lib/server-operators';
import {
  activateDraft,
  awaitActivation,
  changePolicy,
  disconnect,
  findObstacle,
  readOverview,
  saveDraft,
  takePendingActivation,
} from '@colanode/server/lib/sign-in-provider/changes';
import { findIssuerProblem } from '@colanode/server/lib/sign-in-provider/client';
import { takeTicket } from '@colanode/server/lib/sign-in-provider/flow';
import {
  findLinkedAccountId,
  holdTicketProvider,
  linkPerson,
  noteProviderSignIn,
} from '@colanode/server/lib/sign-in-provider/linking';
import {
  approveLinkRequest,
  declineLinkRequest,
} from '@colanode/server/lib/sign-in-provider/requests';
import {
  holdActiveProvider,
  previewRequirement,
  readActiveProvider,
  requiresProvider,
} from '@colanode/server/lib/sign-in-provider/settings';

const error = (message: string) => ({
  code: ApiErrorCode.ProviderSignInFailed,
  message,
});
const denied = {
  code: ApiErrorCode.Forbidden,
  message: 'Server operator access is required.',
};
const expired = error('This sign-in has expired. Please start again.');
const stale = error(
  'The settings changed in the meantime. Look at them again before you save.'
);
const noDomains = error('Enter the email domains of your organization.');
const linkedElsewhere = error(
  'That sign-in already belongs to another account, or your account is connected to a different one.'
);

const issuerProblems = {
  address: 'Enter the https address that your provider gives as its issuer.',
  shared:
    'This address serves every organization. Enter the one that belongs to yours.',
  domains:
    'This provider serves everybody. Enter the email domains of your organization.',
};
const obstacles = {
  'not-https':
    'People have to reach this server with https before it can be connected.',
  'no-key':
    'This server has nowhere to keep the key for the client secret. Set it in the server configuration.',
};

/** A person's own link to the provider. */
export const ownSignInProviderRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });

  instance.get('/', async (request) => {
    const { account } = request;
    const provider = await readActiveProvider();
    const verification = await readReauthenticationMethods(account);
    if (!provider)
      return {
        provider: null,
        linkedAt: null,
        required: false,
        verification,
      } satisfies OwnProviderLink;
    const row = await database
      .selectFrom('accounts')
      .leftJoin('account_identities as identity', (join) =>
        join
          .onRef('identity.account_id', '=', 'accounts.id')
          .on('identity.issuer', '=', provider.settings.issuer)
      )
      .select(['accounts.id', 'accounts.email', 'identity.linked_at'])
      .where('accounts.id', '=', account.id)
      .executeTakeFirstOrThrow();
    return {
      provider: provider.settings.name,
      linkedAt: row.linked_at?.toISOString() ?? null,
      required: await requiresProvider(row, provider),
      verification,
    } satisfies OwnProviderLink;
  });

  instance.post(
    '/link',
    {
      schema: {
        body: providerTicketInputSchema.extend(
          accountProofSchema.omit({ providerConfirmation: true }).shape
        ),
      },
    },
    async (request, reply) => {
      const { ticket, verifier, ...proof } = request.body;
      const refusal = await refusePasswordOrGoogle(request.account.id, proof);
      if (refusal) {
        const { status, ...problem } = refusal;
        return reply.code(status).send(problem);
      }
      const taken = await takeTicket({ ticket, verifier }, 'link');
      if (!taken) return reply.code(400).send(expired);
      const result = await database.transaction().execute(async (tx) => {
        const provider = await holdTicketProvider(tx, taken);
        if (!provider) return 'expired' as const;
        return (await linkPerson(tx, {
          accountId: request.account.id,
          person: taken.person,
          connectionId: provider.connectionId,
          actorId: request.account.id,
        }))
          ? ('linked' as const)
          : ('elsewhere' as const);
      });
      if (result === 'expired') return reply.code(400).send(expired);
      if (result === 'elsewhere') return reply.code(409).send(linkedElsewhere);
      return reply.code(204).send();
    }
  );

  instance.post(
    '/confirm',
    { schema: { body: providerConfirmInputSchema } },
    async (request, reply) => {
      const { action, ...input } = request.body;
      const taken = await takeTicket(input, 'confirm');
      if (!taken) return reply.code(400).send(expired);
      const connectionId = await database.transaction().execute(async (tx) => {
        const provider = await holdTicketProvider(tx, taken);
        if (
          !provider ||
          (await findLinkedAccountId(tx, taken.person)) !== request.account.id
        )
          return null;
        await noteProviderSignIn(tx, taken.person, provider.connectionId);
        return provider.connectionId;
      });
      if (!connectionId)
        return reply
          .code(400)
          .send(error('Sign in as the person you are signed in as here.'));
      return {
        providerConfirmation: await createConfirmation(
          request.account,
          action,
          connectionId
        ),
      };
    }
  );

  done();
};

export const signInProviderRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  instance.addHook('preHandler', async (request, reply) => {
    const allowed = await database
      .transaction()
      .execute((tx) => canDelegateManagement(tx, request.account.id, null));
    if (!allowed) return reply.code(403).send(denied);
  });

  instance.get('/', async (request) => {
    return {
      ...(await readOverview(request.account.id)),
      verification: await readReauthenticationMethods(request.account),
    } satisfies SignInProviderOverview;
  });

  instance.post(
    '/preview',
    { schema: { body: providerPreviewInputSchema } },
    (request) => previewRequirement(request.body)
  );

  // Changes nothing for anybody yet. The operator signs in with it next.
  instance.post(
    '/draft',
    { schema: { body: providerActivationInputSchema } },
    async (request, reply) => {
      const { settings, clientSecret, expectedVersion, challenge, ...proof } =
        request.body;
      const obstacle = findObstacle();
      if (obstacle) return reply.code(400).send(error(obstacles[obstacle]));
      const problem = findIssuerProblem(settings);
      if (problem) return reply.code(400).send(error(issuerProblems[problem]));
      if (
        settings.emailDomains.length === 0 &&
        (settings.emailTrust === 'administrator-managed' ||
          settings.required === 'organization')
      )
        return reply.code(400).send(noDomains);
      const refusal = await refuseReauthentication(
        request.account,
        proof,
        'sign-in-provider'
      );
      if (refusal) {
        const { status, ...body } = refusal;
        return reply.code(status).send(body);
      }
      const result = await database.transaction().execute(async (tx) => {
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return 'denied' as const;
        return saveDraft(tx, { settings, clientSecret, expectedVersion });
      });
      if (result === 'denied') return reply.code(403).send(denied);
      if (result === 'stale') return reply.code(409).send(stale);
      if (result === 'no-secret')
        return reply.code(400).send(error('Enter the client secret.'));
      await awaitActivation(challenge, {
        accountId: request.account.id,
        deviceId: request.account.deviceId,
        draftVersion: result.draftVersion,
        version: expectedVersion,
      });
      return reply.code(204).send();
    }
  );

  instance.post(
    '/activate',
    { schema: { body: providerTicketInputSchema } },
    async (request, reply) => {
      const ticket = await takeTicket(request.body, 'activate');
      const pending =
        ticket && (await takePendingActivation(ticket, request.account));
      if (!pending) return reply.code(400).send(expired);
      const result = await database.transaction().execute(async (tx) => {
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return 'denied' as const;
        return activateDraft(tx, { account: request.account, pending, ticket });
      });
      if (result === 'denied') return reply.code(403).send(denied);
      if (result === 'stale') return reply.code(409).send(stale);
      if (result === 'linked-elsewhere')
        return reply.code(409).send(linkedElsewhere);
      eventBus.publish({ type: 'sign-in-provider.updated' });
      return reply.code(204).send();
    }
  );

  instance.put(
    '/policy',
    { schema: { body: providerPolicyInputSchema } },
    async (request, reply) => {
      const {
        name,
        required,
        signInAgainAfterDays,
        expectedVersion,
        ...proof
      } = request.body;
      const refusal = await refuseReauthentication(
        request.account,
        proof,
        'sign-in-provider'
      );
      if (refusal) {
        const { status, ...body } = refusal;
        return reply.code(status).send(body);
      }
      const result = await database.transaction().execute(async (tx) => {
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return 'denied' as const;
        return changePolicy(tx, {
          actorId: request.account.id,
          expectedVersion,
          policy: { name, required, signInAgainAfterDays },
        });
      });
      if (result === 'denied') return reply.code(403).send(denied);
      if (result === 'stale') return reply.code(409).send(stale);
      if (result === 'no-domains') return reply.code(400).send(noDomains);
      if (result === 'not-linked')
        return reply
          .code(409)
          .send(
            error(
              'Sign in through the provider yourself first, so that you are not shut out.'
            )
          );
      eventBus.publish({ type: 'sign-in-provider.updated' });
      return reply.code(204).send();
    }
  );

  instance.post(
    '/requests/approve',
    { schema: { body: providerRequestApprovalSchema } },
    async (request, reply) => {
      const { id, accountId, replace, ...proof } = request.body;
      const refusal = await refuseReauthentication(
        request.account,
        proof,
        'sign-in-provider'
      );
      if (refusal) {
        const { status, ...body } = refusal;
        return reply.code(status).send(body);
      }
      const result = await database.transaction().execute(async (tx) => {
        // Nobody becomes an operator while this looks at who is one.
        await lockServerOperators(tx);
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return 'denied' as const;
        const provider = await holdActiveProvider(tx);
        return (
          provider &&
          approveLinkRequest(tx, {
            id,
            accountId,
            replace,
            actorId: request.account.id,
            provider,
          })
        );
      });
      if (result === 'denied') return reply.code(403).send(denied);
      if (result === 'operator')
        return reply
          .code(409)
          .send(
            error('Server operators connect their own account themselves.')
          );
      if (!result) return reply.code(409).send(stale);
      publishDevicesSignedOut(accountId, result.removedDevices);
      return reply.code(204).send();
    }
  );

  // Changes nothing for the person, who can ask again.
  instance.post(
    '/requests/decline',
    { schema: { body: providerRequestDeclineSchema } },
    async (request, reply) => {
      await declineLinkRequest(request.body.id);
      return reply.code(204).send();
    }
  );

  instance.post(
    '/disconnect',
    { schema: { body: providerDisconnectInputSchema } },
    async (request, reply) => {
      const { expectedVersion, ...proof } = request.body;
      const refusal = await refuseReauthentication(
        request.account,
        proof,
        'sign-in-provider'
      );
      if (refusal) {
        const { status, ...body } = refusal;
        return reply.code(status).send(body);
      }
      const result = await database.transaction().execute(async (tx) => {
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return 'denied' as const;
        return disconnect(tx, {
          actorId: request.account.id,
          expectedVersion,
        });
      });
      if (result === 'denied') return reply.code(403).send(denied);
      if (result === 'stale') return reply.code(409).send(stale);
      eventBus.publish({ type: 'sign-in-provider.updated' });
      return reply.code(204).send();
    }
  );

  done();
};
