import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  workspaceRequestInputSchema,
  workspaceRequestReturnSchema,
} from '@colanode/core';
import {
  approveWorkspaceRequest,
  askForWorkspace,
  listOwnWorkspaceRequests,
  listWorkspaceRequests,
  returnWorkspaceRequest,
  revokeWorkspaceRequest,
  withdrawWorkspaceRequest,
  type WorkspaceRequestRefusal,
} from '@colanode/server/lib/workspace-requests';

const params = z.object({ id: z.uuid() });
const page = z.object({
  after: z
    .string()
    .regex(/^[1-9]\d{0,17}$/)
    .optional(),
});

const refusals: Record<
  WorkspaceRequestRefusal,
  { status: 403 | 404 | 409; code: ApiErrorCode; message: string }
> = {
  disabled: {
    status: 409,
    code: ApiErrorCode.BadRequest,
    message: 'This server does not take requests for workspaces.',
  },
  denied: {
    status: 403,
    code: ApiErrorCode.Forbidden,
    message: 'Server operator access is required.',
  },
  'not-needed': {
    status: 409,
    code: ApiErrorCode.BadRequest,
    message: 'This account needs no approval for that.',
  },
  'already-open': {
    status: 409,
    code: ApiErrorCode.BadRequest,
    message: 'This has been asked for already.',
  },
  'too-many': {
    status: 409,
    code: ApiErrorCode.BadRequest,
    message: 'Too many requests are open. Withdraw one first.',
  },
  missing: {
    status: 404,
    code: ApiErrorCode.NotFound,
    message: 'This request was not found.',
  },
  changed: {
    status: 409,
    code: ApiErrorCode.BadRequest,
    message: 'This request has changed in the meantime.',
  },
  inactive: {
    status: 409,
    code: ApiErrorCode.AccountNotFound,
    message: 'This account cannot sign in at the moment.',
  },
};

const refuse = (refusal: WorkspaceRequestRefusal) => {
  const { status, ...error } = refusals[refusal];
  return { status, error };
};

/** The requests of the one who is signed in. */
export const ownWorkspaceRequestRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  instance.get('/', async (request) => ({
    requests: await listOwnWorkspaceRequests(request.account.id),
  }));
  instance.post(
    '/',
    { schema: { body: workspaceRequestInputSchema } },
    async (request, reply) => {
      const result = await askForWorkspace(request.account.id, request.body);
      if (typeof result !== 'string') return result;
      const { status, error } = refuse(result);
      return reply.code(status).send(error);
    }
  );
  instance.post(
    '/:id/withdraw',
    { schema: { params } },
    async (request, reply) => {
      const result = await withdrawWorkspaceRequest(
        request.account.id,
        request.params.id
      );
      if (result === 'withdrawn') return reply.code(204).send();
      const { status, error } = refuse(result);
      return reply.code(status).send(error);
    }
  );
  done();
};

/** What server administrators see and decide. */
export const workspaceRequestRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  for (const [url, list] of [
    ['/', 'waiting'],
    ['/history', 'history'],
  ] as const)
    instance.get(
      url,
      { schema: { querystring: page } },
      async (request, reply) => {
        const result = await listWorkspaceRequests(
          request.account.id,
          list,
          request.query.after
        );
        if (result) return result;
        const { status, error } = refuse('denied');
        return reply.code(status).send(error);
      }
    );
  instance.post(
    '/:id/approve',
    { schema: { params } },
    async (request, reply) => {
      const result = await approveWorkspaceRequest(
        request.account.id,
        request.params.id
      );
      if (result === 'approved') return reply.code(204).send();
      const { status, error } = refuse(result);
      return reply.code(status).send(error);
    }
  );
  for (const [url, decide] of [
    ['/:id/return', returnWorkspaceRequest],
    ['/:id/revoke', revokeWorkspaceRequest],
  ] as const)
    instance.post(
      url,
      { schema: { params, body: workspaceRequestReturnSchema } },
      async (request, reply) => {
        const result = await decide(
          request.account.id,
          request.params.id,
          request.body.reason
        );
        if (result === 'returned' || result === 'revoked')
          return reply.code(204).send();
        const { status, error } = refuse(result);
        return reply.code(status).send(error);
      }
    );
  done();
};
