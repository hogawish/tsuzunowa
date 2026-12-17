import { FastifyPluginCallback } from 'fastify';

import { accountAuthenticator } from '@colanode/server/api/client/plugins/account-auth';
import {
  canCreateWorkspace,
  canManageWorkspaceCreation,
  readPersonalWorkspaceAllowance,
} from '@colanode/server/lib/creation-policy';

import { accountPasswordChangeRoute } from './account-password-change';
import { accountSyncRoute } from './account-sync';
import { accountUpdateRoute } from './account-update';
import { workspaceCreationGrantRoutes } from './workspace-creation-grants';

export const accountRoutes: FastifyPluginCallback = (instance, _, done) => {
  instance.register((subInstance) => {
    subInstance.register(accountAuthenticator);

    subInstance.get('/creation-capabilities', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const accountId = request.account.id;
      const [createWorkspace, manageWorkspaceCreation, personalWorkspace] =
        await Promise.all([
          canCreateWorkspace(accountId),
          canManageWorkspaceCreation(accountId),
          readPersonalWorkspaceAllowance(accountId),
        ]);
      return {
        createWorkspace,
        ...(personalWorkspace && { personalWorkspace }),
        ...(manageWorkspaceCreation && { manageWorkspaceCreation }),
      };
    });
    subInstance.register(workspaceCreationGrantRoutes, {
      prefix: '/workspace-creation-grants',
    });
    subInstance.register(accountPasswordChangeRoute);
    subInstance.register(accountSyncRoute);
    subInstance.register(accountUpdateRoute);
  });

  done();
};
