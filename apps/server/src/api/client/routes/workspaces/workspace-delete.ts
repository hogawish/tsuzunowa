import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  workspaceOutputSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { cleanDeletedWorkspace } from '@colanode/server/lib/workspace-deletion';

export const workspaceDeleteRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.route({
    method: 'DELETE',
    url: '/',
    schema: {
      params: z.object({
        workspaceId: z.string(),
      }),
      response: {
        200: workspaceOutputSchema,
        400: apiErrorOutputSchema,
        403: apiErrorOutputSchema,
        404: apiErrorOutputSchema,
      },
    },
    handler: async (request, reply) => {
      const workspaceId = request.params.workspaceId;

      if (request.workspace.user.role !== 'owner') {
        return reply.code(403).send({
          code: ApiErrorCode.WorkspaceDeleteNotAllowed,
          message:
            'You are not allowed to delete this workspace. Only owners can delete workspaces.',
        });
      }

      const workspace = await database
        .transaction()
        .execute((trx) =>
          trx
            .deleteFrom('workspaces')
            .returningAll()
            .where('id', '=', workspaceId)
            .executeTakeFirst()
        );

      if (!workspace) {
        return reply.code(404).send({
          code: ApiErrorCode.WorkspaceNotFound,
          message: 'Workspace not found.',
        });
      }

      await cleanDeletedWorkspace(workspaceId);

      return {
        id: workspace.id,
        kind: workspace.kind ?? undefined,
        name: workspace.name,
        description: workspace.description,
        avatar: workspace.avatar,
        status: workspace.status,
        user: {
          id: request.workspace.user.id,
          accountId: request.workspace.user.accountId,
          role: request.workspace.user.role,
        },
      };
    },
  });

  done();
};
