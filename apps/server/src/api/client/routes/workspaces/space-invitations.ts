import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { ApiErrorCode } from '@colanode/core';
import { directGuestUnavailable } from '@colanode/server/lib/creation-policy';
import {
  acceptSpaceInvitation,
  cancelSpaceInvitation,
  inviteToSpace,
  listSpaceInvitations,
} from '@colanode/server/lib/space-invitations';

const params = z.object({
  workspaceId: z.string(),
  spaceId: z.string(),
});
const email = z.string().trim().max(256).pipe(z.email());
const unavailable = {
  code: ApiErrorCode.NotFound,
  message: 'Space invitation settings are unavailable.',
};

export const spaceInvitationRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });

  instance.get('/:spaceId', { schema: { params } }, async (request, reply) => {
    const { spaceId } = request.params;
    const { id: workspaceId, user } = request.workspace;
    const invitations = await listSpaceInvitations({
      workspaceId,
      spaceId,
      inviterId: user.id,
    });
    if (!invitations) return reply.code(404).send(unavailable);
    return { invitations };
  });

  instance.post(
    '/:spaceId',
    {
      schema: {
        params,
        body: z.object({
          email,
          role: z.enum(['viewer', 'editor']),
          direct: z.boolean().optional(),
        }),
      },
    },
    async (request, reply) => {
      const { spaceId } = request.params;
      const { id: workspaceId, user } = request.workspace;
      const invitation = await inviteToSpace({
        workspaceId,
        spaceId,
        inviterId: user.id,
        ...request.body,
      });
      if (!invitation && request.body.direct)
        return reply.code(403).send({
          code: ApiErrorCode.UserInviteNoAccess,
          message: directGuestUnavailable,
        });
      if (!invitation) return reply.code(404).send(unavailable);
      return invitation;
    }
  );

  instance.delete(
    '/:spaceId',
    { schema: { params, body: z.object({ email }) } },
    async (request, reply) => {
      const { spaceId } = request.params;
      const { id: workspaceId, user } = request.workspace;
      const canceled = await cancelSpaceInvitation({
        workspaceId,
        spaceId,
        inviterId: user.id,
        email: request.body.email,
      });
      if (!canceled) return reply.code(404).send(unavailable);
      return {};
    }
  );
  done();
};

export const spaceInvitationAcceptRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.post(
    '/space-invitations/accept',
    {
      schema: {
        body: z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const result = await acceptSpaceInvitation(
        request.account.id,
        request.body.token
      );
      if (!result) {
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'This Space invitation is unavailable for this account.',
        });
      }
      return result;
    }
  );
  done();
};
