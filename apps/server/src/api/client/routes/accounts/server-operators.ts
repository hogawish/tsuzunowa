import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  ApiErrorCode,
  serverOperatorChangeInputSchema,
  type ServerOperators,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';
import {
  readReauthenticationMethods,
  refuseReauthentication,
} from '@colanode/server/lib/reauthentication';
import {
  addServerOperator,
  type AddServerOperatorResult,
  listServerOperators,
  recordServerOperatorVisit,
  removeServerOperator,
  type RemoveServerOperatorResult,
} from '@colanode/server/lib/server-operator-changes';

type Refusal = Exclude<
  AddServerOperatorResult | RemoveServerOperatorResult,
  'added' | 'removed'
>;

const refusals: Record<
  Refusal,
  { status: 403 | 409; code: ApiErrorCode; message: string }
> = {
  denied: {
    status: 403,
    code: ApiErrorCode.Forbidden,
    message: 'Server operator access is required.',
  },
  already: {
    status: 409,
    code: ApiErrorCode.BadRequest,
    message: 'This person is already a server operator.',
  },
  'not-active': {
    status: 409,
    code: ApiErrorCode.AccountNotFound,
    message: 'Only an account that can sign in can become a server operator.',
  },
  configured: {
    status: 409,
    code: ApiErrorCode.Forbidden,
    message:
      'The server configuration names this operator. Remove them there and restart the server.',
  },
  'not-operator': {
    status: 409,
    code: ApiErrorCode.BadRequest,
    message: 'This person is not a server operator.',
  },
  'last-operator': {
    status: 409,
    code: ApiErrorCode.Forbidden,
    message:
      'The last active server operator cannot be removed. Add another one first.',
  },
};

export const serverOperatorRoutes: FastifyPluginCallbackZod = (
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
    if (!allowed) {
      const { status, ...error } = refusals.denied;
      return reply.code(status).send(error);
    }
  });

  instance.get('/', async (request) => {
    const output: ServerOperators = {
      operators: await listServerOperators(request.account.id),
      verification: await readReauthenticationMethods(request.account),
    };
    return output;
  });

  // The app says so itself. It also asks for some of this page's data
  // elsewhere, such as the number of waiting accounts in the sidebar.
  instance.post('/opened', async (request, reply) => {
    await recordServerOperatorVisit(request.account.id);
    return reply.code(204).send();
  });

  for (const { url, change } of [
    { url: '/add', change: addServerOperator },
    { url: '/remove', change: removeServerOperator },
  ])
    instance.post(
      url,
      { schema: { body: serverOperatorChangeInputSchema } },
      async (request, reply) => {
        const { accountId, ...proof } = request.body;
        const actorId = request.account.id;
        const refusal = await refuseReauthentication(
          request.account,
          proof,
          'server-operators'
        );
        if (refusal) {
          const { status, ...error } = refusal;
          return reply.code(status).send(error);
        }
        const result = await change({ accountId, actorId });
        if (result === 'added' || result === 'removed') return { accountId };
        const { status, ...error } = refusals[result];
        return reply.code(status).send(error);
      }
    );
  done();
};
