import { createRoute, redirect } from '@tanstack/react-router';

import { AccessMonitor } from '@colanode/ui/components/accounts/access-monitor';
import { AccountApprovals } from '@colanode/ui/components/accounts/account-approvals';
import { AccountSuspensions } from '@colanode/ui/components/accounts/account-suspensions';
import { AccountVerificationSettings } from '@colanode/ui/components/accounts/account-verification-settings';
import {
  ServerAgentKeys,
  AdminManagementKeys,
} from '@colanode/ui/components/accounts/agent-keys';
import { AgentMembershipDelegations } from '@colanode/ui/components/accounts/agent-membership-delegations';
import { IpRestrictionSettings } from '@colanode/ui/components/accounts/ip-restriction-settings';
import { ServerAppearanceSettings } from '@colanode/ui/components/accounts/server-appearance-settings';
import { ServerBrowserStorageSettings } from '@colanode/ui/components/accounts/server-browser-storage-settings';
import { ServerNoticeSettings } from '@colanode/ui/components/accounts/server-notice-settings';
import { ServerStorage } from '@colanode/ui/components/accounts/storage/server-storage';
import { ServerUsage } from '@colanode/ui/components/accounts/usage/server-usage';
import { WorkspaceCreationManagement } from '@colanode/ui/components/accounts/workspace-creation-management';
import { BreadcrumbItem } from '@colanode/ui/components/layouts/containers/breadcrumb-item';
import { Container } from '@colanode/ui/components/layouts/containers/container';
import { TabItem } from '@colanode/ui/components/layouts/tabs/tab-item';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useQuery } from '@colanode/ui/hooks/use-query';
import { defaultIcons } from '@colanode/ui/lib/assets';
import { getWorkspaceUserId } from '@colanode/ui/routes/utils';
import {
  workspaceRoute,
  workspaceMaskRoute,
} from '@colanode/ui/routes/workspace';

const ServerAdministration = () => {
  const { accountId, workspaceId } = useWorkspace();
  const capability = useQuery(
    {
      type: 'agent.keys',
      operation: 'management-capability',
      accountId,
      workspaceId,
    },
    { retry: false }
  );
  const allowed =
    capability.data?.operation === 'management-capability' &&
    capability.data.server;
  return (
    <Container
      type="full"
      breadcrumb={
        <BreadcrumbItem
          id="server-administration"
          avatar={defaultIcons.settings}
          name="Server administration"
        />
      }
    >
      <div className="max-w-4xl space-y-8">
        <h2 className="text-2xl font-semibold">Server administration</h2>
        {allowed ? (
          <>
            <AccountVerificationSettings accountId={accountId} />
            <ServerAppearanceSettings key={accountId} accountId={accountId} />
            <ServerNoticeSettings
              key={`notice-${accountId}`}
              accountId={accountId}
            />
            <ServerBrowserStorageSettings
              key={'browser-storage-' + accountId}
              accountId={accountId}
            />
            <IpRestrictionSettings
              key={`ip-restriction-${accountId}`}
              accountId={accountId}
            />
            <AccountSuspensions accountId={accountId} />
            <AccountApprovals accountId={accountId} />
            <AccessMonitor accountId={accountId} />
            <AgentMembershipDelegations accountId={accountId} />
            <ServerAgentKeys accountId={accountId} />
            <AdminManagementKeys
              accountId={accountId}
              audience={{ audience: 'server' }}
            />
            <WorkspaceCreationManagement accountId={accountId} />
            <ServerStorage key={accountId} accountId={accountId} />
            <ServerUsage accountId={accountId} />
          </>
        ) : (
          <p role="status">
            {capability.isFetching
              ? 'Checking access…'
              : 'Server operator access is required.'}
          </p>
        )}
      </div>
    </Container>
  );
};

export const serverAdministrationRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/server-administration',
  component: ServerAdministration,
  context: () => ({
    tab: (
      <TabItem
        id="server-administration"
        avatar={defaultIcons.settings}
        name="Server administration"
      />
    ),
  }),
});
export const serverAdministrationMaskRoute = createRoute({
  getParentRoute: () => workspaceMaskRoute,
  path: '/server-administration',
  component: () => null,
  beforeLoad: (ctx) => {
    const userId = getWorkspaceUserId(ctx.params.workspaceId);
    if (userId)
      throw redirect({
        to: '/workspace/$userId/server-administration',
        params: { userId },
        replace: true,
      });
  },
});
