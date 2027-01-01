import { FastifyPluginCallback } from 'fastify';

import { accountAuthenticator } from '@colanode/server/api/client/plugins/account-auth';
import {
  canCreateWorkspace,
  canManageWorkspaceCreation,
  readPersonalWorkspaceAllowance,
} from '@colanode/server/lib/creation-policy';
import { readMovePermission } from '@colanode/server/lib/workspace-moves';
import { canRequestWorkspace } from '@colanode/server/lib/workspace-requests';

import { accessMonitorRoutes } from './access-monitor';
import { accountApprovalRoutes } from './account-approvals';
import { accountPasswordChangeRoute } from './account-password-change';
import { accountRecoveryInventoryRoutes } from './account-recovery-inventory';
import { accountSuspensionRoutes } from './account-suspensions';
import { accountSyncRoute } from './account-sync';
import { accountUpdateRoute } from './account-update';
import { accountVerificationSettingsRoutes } from './account-verification-settings';
import { ownAgentKeyRoutes, serverAgentKeyRoutes } from './agent-keys';
import { ownManagementRoutes, adminManagementRoutes } from './agent-management';
import { agentMembershipDelegationRoutes } from './agent-membership-delegations';
import { ipRestrictionRoutes } from './ip-restriction';
import { serverAppearanceRoutes } from './server-appearance';
import { serverBrowserStorageRoutes } from './server-browser-storage';
import { serverNoticeRoutes } from './server-notice';
import { serverOperatorRoutes } from './server-operators';
import { serverStorageRoutes } from './server-storage';
import { serverUsageRoutes } from './server-usage';
import {
  ownSignInProviderRoutes,
  signInProviderRoutes,
} from './sign-in-provider';
import { workspaceCreationGrantRoutes } from './workspace-creation-grants';
import { workspaceMoveRoutes } from './workspace-moves';
import {
  ownWorkspaceRequestRoutes,
  workspaceRequestRoutes,
} from './workspace-requests';

export const accountRoutes: FastifyPluginCallback = (instance, _, done) => {
  instance.register((subInstance) => {
    subInstance.register(accountAuthenticator);

    subInstance.get('/creation-capabilities', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const accountId = request.account.id;
      const [
        createWorkspace,
        manageWorkspaceCreation,
        personalWorkspace,
        requestWorkspace,
        moveWorkspace,
      ] = await Promise.all([
        canCreateWorkspace(accountId),
        canManageWorkspaceCreation(accountId),
        readPersonalWorkspaceAllowance(accountId),
        canRequestWorkspace(accountId),
        readMovePermission(accountId),
      ]);
      return {
        createWorkspace,
        ...(personalWorkspace && { personalWorkspace }),
        ...(manageWorkspaceCreation && { manageWorkspaceCreation }),
        ...(requestWorkspace && { requestWorkspace }),
        moveWorkspace,
      };
    });
    subInstance.register(workspaceCreationGrantRoutes, {
      prefix: '/workspace-creation-grants',
    });
    subInstance.register(ownWorkspaceRequestRoutes, {
      prefix: '/workspace-requests',
    });
    subInstance.register(workspaceMoveRoutes, { prefix: '/workspace-moves' });
    subInstance.register(workspaceRequestRoutes, {
      prefix: '/server-administration/workspace-requests',
    });
    subInstance.register(adminManagementRoutes, {
      prefix: '/server-administration/management-keys',
    });
    subInstance.register(ownManagementRoutes, {
      prefix: '/agent-management-keys',
    });
    subInstance.register(ownAgentKeyRoutes, { prefix: '/agent-keys' });
    subInstance.register(serverAgentKeyRoutes, {
      prefix: '/server-administration/agent-keys',
    });
    subInstance.register(agentMembershipDelegationRoutes, {
      prefix: '/server-administration/agent-membership-delegations',
    });
    subInstance.register(serverNoticeRoutes, {
      prefix: '/server-administration/notice',
    });
    subInstance.register(serverAppearanceRoutes, {
      prefix: '/server-administration/appearance',
    });
    subInstance.register(serverBrowserStorageRoutes, {
      prefix: '/server-administration/browser-storage',
    });
    subInstance.register(serverStorageRoutes, {
      prefix: '/server-administration/storage',
    });
    subInstance.register(serverUsageRoutes, {
      prefix: '/server-administration/usage',
    });
    subInstance.register(accountVerificationSettingsRoutes, {
      prefix: '/server-administration/account-verification',
    });
    subInstance.register(ipRestrictionRoutes, {
      prefix: '/server-administration/ip-restriction',
    });
    subInstance.register(ownSignInProviderRoutes, {
      prefix: '/sign-in-provider',
    });
    subInstance.register(signInProviderRoutes, {
      prefix: '/server-administration/sign-in-provider',
    });
    subInstance.register(accountApprovalRoutes, {
      prefix: '/server-administration/account-approvals',
    });
    subInstance.register(accessMonitorRoutes, {
      prefix: '/server-administration/access',
    });
    subInstance.register(accountSuspensionRoutes, {
      prefix: '/server-administration/accounts',
    });
    subInstance.register(serverOperatorRoutes, {
      prefix: '/server-administration/operators',
    });
    subInstance.register(accountRecoveryInventoryRoutes, {
      prefix: '/server-administration/account-recovery-inventory',
    });
    subInstance.register(accountPasswordChangeRoute);
    subInstance.register(accountSyncRoute);
    subInstance.register(accountUpdateRoute);
  });

  done();
};
