import type { FastifyReply } from 'fastify';
import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  spaceCreationInputSchema,
  spaceCreationOutputSchema,
  workspaceRoleTexts,
} from '@colanode/core';
import {
  readSpaceCreation,
  setSpaceCreationMode,
  setSpaceCreator,
} from '@colanode/server/lib/creation-policy';
import { eventBus } from '@colanode/server/lib/event-bus';

const response = {
  200: spaceCreationOutputSchema,
  400: apiErrorOutputSchema,
  403: apiErrorOutputSchema,
  404: apiErrorOutputSchema,
};
const person = '/people/:userId';
const params = z.looseObject({ userId: z.string().min(1).max(30) });

/**
 * Who may create spaces in a workspace, for its owner and administrators.
 * `/space-creation-policy` remains for older apps, which refuse an answer with
 * anything new in it.
 */
export const spaceCreationRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
  });

  const forbidden = (reply: FastifyReply) =>
    reply.code(403).send({
      code: ApiErrorCode.Forbidden,
      message: 'Workspace administrator access is required.',
    });

  const changed = (workspaceId: string) =>
    eventBus.publish({ type: 'workspace.updated', workspaceId });

  instance.get('/', { schema: { response } }, async (request, reply) => {
    return (await readSpaceCreation(request.workspace)) ?? forbidden(reply);
  });

  instance.put(
    '/',
    { schema: { body: spaceCreationInputSchema, response } },
    async (request, reply) => {
      const { workspace } = request;
      const result = await setSpaceCreationMode(workspace, request.body.mode);
      if (!result) return forbidden(reply);
      if (result.changed) changed(workspace.id);
      return (await readSpaceCreation(workspace)) ?? forbidden(reply);
    }
  );

  for (const [method, allowed] of [
    ['PUT', true],
    ['DELETE', false],
  ] as const)
    instance.route({
      method,
      url: person,
      schema: { params, response },
      handler: async (request, reply) => {
        const { workspace } = request;
        const result = await setSpaceCreator(
          workspace,
          request.params.userId,
          allowed
        );
        switch (result) {
          case 'forbidden':
            return forbidden(reply);
          case 'missing':
            return reply.code(404).send({
              code: ApiErrorCode.UserNotFound,
              message: 'This person is not a member of the workspace.',
            });
          case 'not-collaborator':
            return reply.code(400).send({
              code: ApiErrorCode.BadRequest,
              message: `Only people with the ${workspaceRoleTexts.collaborator.name} role can be chosen.`,
            });
          case 'suspended':
            return reply.code(400).send({
              code: ApiErrorCode.BadRequest,
              message: 'This account is suspended.',
            });
          case 'changed':
            changed(workspace.id);
        }
        return (await readSpaceCreation(workspace)) ?? forbidden(reply);
      },
    });

  done();
};
