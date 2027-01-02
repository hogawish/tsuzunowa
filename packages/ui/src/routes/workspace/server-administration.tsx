import { createRoute, redirect } from '@tanstack/react-router';
import { useEffect } from 'react';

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
import { ServerBackups } from '@colanode/ui/components/accounts/server-backups';
import { ServerBrowserStorageSettings } from '@colanode/ui/components/accounts/server-browser-storage-settings';
import { ServerNoticeSettings } from '@colanode/ui/components/accounts/server-notice-settings';
import { ServerOperators } from '@colanode/ui/components/accounts/server-operators';
import { SignInProviderSettings } from '@colanode/ui/components/accounts/sign-in-provider-settings';
import { ServerStorage } from '@colanode/ui/components/accounts/storage/server-storage';
import { ServerUsage } from '@colanode/ui/components/accounts/usage/server-usage';
import { WorkspaceCreationManagement } from '@colanode/ui/components/accounts/workspace-creation-management';
import { BreadcrumbItem } from '@colanode/ui/components/layouts/containers/breadcrumb-item';
import { Container } from '@colanode/ui/components/layouts/containers/container';
import { TabItem } from '@colanode/ui/components/layouts/tabs/tab-item';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useQuery } from '@colanode/ui/hooks/use-query';
import {
  findServerAdministrationMenu,
  serverAdministrationMenus,
  type ServerAdministrationSection,
} from '@colanode/ui/lib/server-administration';
import { getWorkspaceUserId } from '@colanode/ui/routes/utils';
import {
  workspaceRoute,
  workspaceMaskRoute,
} from '@colanode/ui/routes/workspace';

const defaultMenu = serverAdministrationMenus[0]!;

// "General" alone would also describe the workspace and account settings.
const pageName = (title: string) => `Server: ${title}`;

// Only the panels of the open menu are mounted, so only they load anything.
const SectionPanels = ({
  section,
  accountId,
}: {
  section: ServerAdministrationSection;
  accountId: string;
}) => {
  switch (section) {
    case 'general':
      return (
        <>
          <ServerAppearanceSettings key={accountId} accountId={accountId} />
          <ServerNoticeSettings
            key={`notice-${accountId}`}
            accountId={accountId}
          />
        </>
      );
    case 'accounts':
      return (
        <>
          <AccountVerificationSettings accountId={accountId} />
          <AccountApprovals accountId={accountId} />
          <AccountSuspensions accountId={accountId} />
          <ServerOperators accountId={accountId} />
          <WorkspaceCreationManagement accountId={accountId} />
        </>
      );
    case 'security':
      return (
        <>
          <IpRestrictionSettings key={accountId} accountId={accountId} />
          <SignInProviderSettings
            key={`sign-in-provider-${accountId}`}
            accountId={accountId}
          />
          <AccessMonitor accountId={accountId} />
        </>
      );
    case 'agent-access':
      return (
        <>
          <AgentMembershipDelegations accountId={accountId} />
          <ServerAgentKeys accountId={accountId} />
          <AdminManagementKeys
            accountId={accountId}
            audience={{ audience: 'server' }}
          />
        </>
      );
    case 'storage-usage':
      return (
        <>
          <ServerBrowserStorageSettings
            key={`browser-storage-${accountId}`}
            accountId={accountId}
          />
          <ServerStorage key={accountId} accountId={accountId} />
          <ServerUsage accountId={accountId} />
        </>
      );
    case 'backups':
      return <ServerBackups accountId={accountId} />;
  }
};

const ServerAdministration = () => {
  const { section } = serverAdministrationSectionRoute.useParams();
  const menu = findServerAdministrationMenu(section) ?? defaultMenu;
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
  const isConfigured =
    menu.section !== 'backups' ||
    (capability.data?.operation === 'management-capability' &&
      capability.data.backups);
  // The list of operators shows when each of them was last here. Nothing on
  // this page depends on whether the server heard it.
  useEffect(() => {
    if (allowed)
      void window.colanode
        .executeMutation({ type: 'server-operator.opened', accountId })
        .catch(() => undefined);
  }, [allowed, accountId]);
  return (
    <Container
      type="full"
      breadcrumb={
        <BreadcrumbItem
          id="server-administration"
          avatar={menu.avatar}
          name={pageName(menu.title)}
        />
      }
    >
      {/* The panels draw their own lines, some above and some below. Draw one
          between each two here, whichever panels a menu holds. */}
      <div className="max-w-4xl space-y-8 [&>section]:border-t-0 [&>section]:border-b [&>section]:pt-0 [&>section]:pb-6 [&>section:last-child]:border-b-0 [&>section>h3]:text-xl">
        <h2 className="text-2xl font-semibold">{menu.title}</h2>
        {allowed && !isConfigured ? (
          <p>This server was not told about a backup.</p>
        ) : allowed ? (
          <SectionPanels section={menu.section} accountId={accountId} />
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

const serverAdministrationTab = (section: string) => {
  const menu = findServerAdministrationMenu(section) ?? defaultMenu;
  return (
    <TabItem
      id="server-administration"
      avatar={menu.avatar}
      name={pageName(menu.title)}
    />
  );
};

export const serverAdministrationSectionRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/server-administration/$section',
  component: ServerAdministration,
  context: (ctx) => ({ tab: serverAdministrationTab(ctx.params.section) }),
  beforeLoad: ({ params }) => {
    if (!findServerAdministrationMenu(params.section))
      throw redirect({
        to: '/workspace/$userId/server-administration/$section',
        params: { userId: params.userId, section: defaultMenu.section },
        replace: true,
      });
  },
});

// Everything used to be on this one page. Bookmarks, open tabs and saved
// locations still lead here.
export const serverAdministrationRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/server-administration',
  component: () => null,
  context: () => ({ tab: serverAdministrationTab(defaultMenu.section) }),
  beforeLoad: ({ params }) => {
    throw redirect({
      to: '/workspace/$userId/server-administration/$section',
      params: { userId: params.userId, section: defaultMenu.section },
      replace: true,
    });
  },
});

export const serverAdministrationSectionMaskRoute = createRoute({
  getParentRoute: () => workspaceMaskRoute,
  path: '/server-administration/$section',
  component: () => null,
  beforeLoad: ({ params }) => {
    const userId = getWorkspaceUserId(params.workspaceId);
    if (userId)
      throw redirect({
        to: '/workspace/$userId/server-administration/$section',
        params: { userId, section: params.section },
        replace: true,
      });
  },
});

export const serverAdministrationMaskRoute = createRoute({
  getParentRoute: () => workspaceMaskRoute,
  path: '/server-administration',
  component: () => null,
  beforeLoad: ({ params }) => {
    const userId = getWorkspaceUserId(params.workspaceId);
    if (userId)
      throw redirect({
        to: '/workspace/$userId/server-administration/$section',
        params: { userId, section: defaultMenu.section },
        replace: true,
      });
  },
});
