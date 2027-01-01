import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  loginOutputSchema,
  serverSetupInputSchema,
} from '@colanode/core';
import { buildLoginSuccessOutput } from '@colanode/server/lib/accounts';
import { completeSetup } from '@colanode/server/lib/server-setup';

/** Registers the first server operator with the link from the server's log. */
export const setupRoute: FastifyPluginCallbackZod = (instance, _, done) => {
  instance.route({
    method: 'POST',
    url: '/setup',
    schema: {
      body: serverSetupInputSchema,
      response: {
        200: loginOutputSchema,
        400: apiErrorOutputSchema,
        429: apiErrorOutputSchema,
      },
    },
    handler: async (request, reply) => {
      const account = await completeSetup(request.body);
      if (!account)
        return reply.code(400).send({
          code: ApiErrorCode.SetupLinkInvalid,
          message:
            'This link has been used or replaced. Look for a newer one in the server log, or sign in.',
        });
      const output = await buildLoginSuccessOutput(account, request.client, {
        method: 'setup-link',
      });
      if (!output) throw new Error('Could not sign in the first operator.');
      return output;
    },
  });

  done();
};
