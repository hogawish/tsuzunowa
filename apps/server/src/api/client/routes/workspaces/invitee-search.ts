import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import { ApiErrorCode, inviteeSearchInputSchema } from '@colanode/core';
import { searchInvitees } from '@colanode/server/lib/invitee-search';
import { isInviteeSearchRateLimited } from '@colanode/server/lib/rate-limits';

export const inviteeSearchRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  // POST keeps names and addresses out of URLs, which proxies log.
  instance.post(
    '/invitee-search',
    { schema: { body: inviteeSearchInputSchema } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (await isInviteeSearchRateLimited(request.account.id)) {
        return reply.code(429).send({
          code: ApiErrorCode.TooManyRequests,
          message: 'Too many searches. Enter the full email address instead.',
        });
      }
      const result = await searchInvitees(request.workspace, request.body);
      if (!result) {
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Searching for people to invite is unavailable.',
        });
      }
      return result;
    }
  );

  done();
};
