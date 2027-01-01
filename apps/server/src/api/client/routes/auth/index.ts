import { FastifyPluginCallback } from 'fastify';

import { ApiErrorCode } from '@colanode/core';
import { accountAuthenticator } from '@colanode/server/api/client/plugins/account-auth';
import { authIpRateLimiter } from '@colanode/server/api/client/plugins/auth-ip-rate-limit';
import { runAsActor } from '@colanode/server/lib/change-actor';
import { isAwaitingSetup } from '@colanode/server/lib/server-setup-state';

import { emailLoginRoute } from './email-login';
import { emailPasswordResetCompleteRoute } from './email-password-reset-complete';
import { emailPasswordResetInitRoute } from './email-password-reset-init';
import { emailRegisterRoute } from './email-register';
import { emailVerifyRoute } from './email-verify';
import { googleLoginRoute } from './google-login';
import { logoutRoute } from './logout';
import { providerRoutes } from './provider';
import { setupRoute } from './setup';

export const authRoutes: FastifyPluginCallback = (instance, _, done) => {
  instance.register((subInstance) => {
    subInstance.register(authIpRateLimiter);
    // Nobody is signed in yet. Registration and sign-in still create accounts
    // and personal workspaces.
    subInstance.addHook('preHandler', (_request, _reply, next) => {
      runAsActor({ type: 'server', source: 'sign-in' }, next);
    });

    subInstance.register(setupRoute);
    subInstance.register((afterSetup) => {
      // The operator comes first, so that nobody else can take a new server.
      afterSetup.addHook('preHandler', async (_request, reply) => {
        if (await isAwaitingSetup())
          return reply.code(400).send({
            code: ApiErrorCode.ServerAwaitingSetup,
            message: 'This server is being set up. Please come back later.',
          });
      });
      afterSetup.register(emailLoginRoute);
      afterSetup.register(emailRegisterRoute);
      afterSetup.register(emailVerifyRoute);
      afterSetup.register(emailPasswordResetInitRoute);
      afterSetup.register(emailPasswordResetCompleteRoute);
      afterSetup.register(googleLoginRoute);
      afterSetup.register(providerRoutes);
    });
  });

  instance.register((subInstance) => {
    subInstance.register(accountAuthenticator);
    subInstance.register(logoutRoute);
  });

  done();
};
