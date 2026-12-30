import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { ApiErrorCode } from '@colanode/core';
import { readAvatar } from '@colanode/server/lib/avatars';
import { setFileHeaders } from '@colanode/server/lib/storage/file-response';

// The form generateId gives an avatar.
const avatarIdPattern = /^[0-9a-z]+av$/;

export const avatarDownloadRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.route({
    method: 'GET',
    url: '/:avatarId',
    schema: {
      params: z.object({
        avatarId: z.string(),
      }),
    },
    handler: async (request, reply) => {
      const { avatarId } = request.params;
      if (!avatarIdPattern.test(avatarId)) {
        return reply.code(404).send({
          code: ApiErrorCode.AvatarDownloadFailed,
          message: 'Avatar not found.',
        });
      }

      try {
        const { data, type } = await readAvatar(avatarId);

        setFileHeaders(reply, { type });
        return reply.send(data);
      } catch {
        return reply.code(500).send({
          code: ApiErrorCode.AvatarDownloadFailed,
          message: 'Failed to download avatar',
        });
      }
    },
  });

  done();
};
