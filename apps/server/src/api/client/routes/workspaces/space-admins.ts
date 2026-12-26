import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  becomeSpaceAdminInputSchema,
} from '@colanode/core';
import { createAccessReader } from '@colanode/server/lib/access-monitor/access';
import {
  becomeSpaceAdmin,
  readSpaceAdminRecords,
} from '@colanode/server/lib/space-admins';

const params = z.looseObject({ spaceId: z.string().min(1).max(30) });
const missing = { code: ApiErrorCode.NotFound, message: 'Space not found.' };

/** Workspace owners making themselves administrator of a space. */
export const spaceAdminRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
  });

  instance.get('/:spaceId', { schema: { params } }, async (request, reply) => {
    const { workspace } = request;
    const { spaceId } = request.params;
    const reader = createAccessReader(workspace.id, workspace.user.id, {
      readsReasonsAs: workspace.user.role,
    });
    if (!(await reader.canReadReason(spaceId)))
      return reply.code(404).send(missing);
    return {
      records: await readSpaceAdminRecords({
        workspaceId: workspace.id,
        spaceId,
      }),
    };
  });

  instance.post(
    '/:spaceId',
    {
      schema: {
        params,
        body: becomeSpaceAdminInputSchema,
        response: {
          204: z.undefined(),
          403: apiErrorOutputSchema,
          404: apiErrorOutputSchema,
          409: apiErrorOutputSchema,
        },
      },
    },
    async (request, reply) => {
      const { workspace } = request;
      const result = await becomeSpaceAdmin(
        { workspaceId: workspace.id, spaceId: request.params.spaceId },
        workspace.user.id,
        request.body.reason
      );
      switch (result) {
        case 'forbidden':
          return reply.code(403).send({
            code: ApiErrorCode.Forbidden,
            message: 'Only a workspace owner can do this.',
          });
        case 'missing':
          return reply.code(404).send(missing);
        case 'already':
          return reply.code(409).send({
            code: ApiErrorCode.BadRequest,
            message: 'You are already an administrator of this space.',
          });
        default:
          return reply.code(204).send();
      }
    }
  );

  done();
};
