import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  spaceCreationPolicyInputSchema,
  spaceCreationPolicyOutputSchema,
} from '@colanode/core';
import {
  readSpaceCreationPolicy,
  setSpaceCreationPolicy,
} from '@colanode/server/lib/creation-policy';
import { eventBus } from '@colanode/server/lib/event-bus';

const path = '/space-creation-policy';
const responses = {
  200: spaceCreationPolicyOutputSchema,
  403: apiErrorOutputSchema,
};
const forbidden = {
  code: ApiErrorCode.Forbidden,
  message: 'Workspace administrator access is required.',
};

export const spaceCreationPolicyRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.get(
    path,
    { schema: { response: responses } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const policy = await readSpaceCreationPolicy(request.workspace);
      if (!policy) return reply.code(403).send(forbidden);
      return policy;
    }
  );

  instance.put(
    path,
    { schema: { body: spaceCreationPolicyInputSchema, response: responses } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const result = await setSpaceCreationPolicy(
        request.workspace,
        request.body.adminsOnly
      );
      if (!result) return reply.code(403).send(forbidden);
      const { changed, ...policy } = result;
      if (changed) {
        eventBus.publish({
          type: 'workspace.updated',
          workspaceId: request.workspace.id,
        });
      }
      return policy;
    }
  );
  done();
};
