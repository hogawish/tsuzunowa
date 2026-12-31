import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  ApiErrorCode,
  workspaceMoveParamsSchema,
  workspaceMoveStartSchema,
} from '@colanode/core';
import {
  cancelWorkspaceMove,
  openWorkspaceMove,
  startWorkspaceMove,
  type WorkspaceMoveRefusal,
} from '@colanode/server/lib/workspace-moves';

const refusals: Record<
  WorkspaceMoveRefusal,
  { status: 403 | 404 | 409; code: ApiErrorCode; message: string }
> = {
  inactive: {
    status: 409,
    code: ApiErrorCode.AccountNotFound,
    message: 'This account cannot sign in at the moment.',
  },
  denied: {
    status: 403,
    code: ApiErrorCode.WorkspaceNoAccess,
    message: 'You cannot create a workspace on this server.',
  },
  missing: {
    status: 404,
    code: ApiErrorCode.NotFound,
    message: 'This move is no longer on the server.',
  },
  'not-approved': {
    status: 409,
    code: ApiErrorCode.BadRequest,
    message: 'There is no approval for this that can be used now.',
  },
  'too-large': {
    status: 409,
    code: ApiErrorCode.BadRequest,
    message: 'This is more than what was approved.',
  },
  opened: {
    status: 409,
    code: ApiErrorCode.BadRequest,
    message: 'This workspace is open already.',
  },
};

/** Moves of a workspace from a device, by the one who is signed in. */
export const workspaceMoveRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  const refuse = (refusal: WorkspaceMoveRefusal) => {
    const { status, ...error } = refusals[refusal];
    return { status, error };
  };
  instance.post(
    '/',
    { schema: { body: workspaceMoveStartSchema } },
    async (request, reply) => {
      const result = await startWorkspaceMove(request.account.id, request.body);
      if (typeof result !== 'string') return { workspace: result };
      const { status, error } = refuse(result);
      return reply.code(status).send(error);
    }
  );
  instance.post(
    '/:moveId/open',
    { schema: { params: workspaceMoveParamsSchema } },
    async (request, reply) => {
      const result = await openWorkspaceMove(
        request.account.id,
        request.params.moveId
      );
      if (typeof result !== 'string') return { workspace: result };
      const { status, error } = refuse(result);
      return reply.code(status).send(error);
    }
  );
  instance.post(
    '/:moveId/cancel',
    { schema: { params: workspaceMoveParamsSchema } },
    async (request, reply) => {
      const result = await cancelWorkspaceMove(
        request.account.id,
        request.params.moveId
      );
      // Nothing is left of it either way.
      if (result === 'cancelled' || result === 'missing')
        return reply.code(204).send();
      const { status, error } = refuse(result);
      return reply.code(status).send(error);
    }
  );
  done();
};
