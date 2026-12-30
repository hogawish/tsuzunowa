import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  spaceDownloadsInputSchema,
  spaceDownloadsSettingsSchema,
} from '@colanode/core';
import {
  readSpaceDownloadsSettings,
  setSpaceDownloads,
} from '@colanode/server/lib/space-downloads';

const params = z.looseObject({ spaceId: z.string().min(1).max(30) });
const forbidden = {
  code: ApiErrorCode.Forbidden,
  message: 'Only an admin of the space can do this.',
};

/** Who may download the attachments of a space, for its administrators. */
export const spaceDownloadsRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
  });

  instance.get(
    '/:spaceId',
    {
      schema: {
        params,
        response: {
          200: spaceDownloadsSettingsSchema,
          403: apiErrorOutputSchema,
        },
      },
    },
    async ({ workspace, params }, reply) => {
      const settings = await readSpaceDownloadsSettings(
        { workspaceId: workspace.id, spaceId: params.spaceId },
        workspace.user.id
      );
      return settings ?? reply.code(403).send(forbidden);
    }
  );

  instance.put(
    '/:spaceId',
    {
      schema: {
        params,
        body: spaceDownloadsInputSchema,
        response: { 204: z.undefined(), 403: apiErrorOutputSchema },
      },
    },
    async ({ workspace, params, body }, reply) =>
      (await setSpaceDownloads(
        { workspaceId: workspace.id, spaceId: params.spaceId },
        workspace.user.id,
        body.downloads
      ))
        ? reply.code(204).send()
        : reply.code(403).send(forbidden)
  );

  done();
};
