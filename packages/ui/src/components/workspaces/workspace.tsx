import { eq, useLiveQuery } from '@tanstack/react-db';

import { getSignedOutReason } from '@colanode/client/lib';
import { WorkspaceKind, WorkspaceRole } from '@colanode/core';
import { collections } from '@colanode/ui/collections';
import { PreviousServerAccount } from '@colanode/ui/components/auth/previous-server-account';
import { ReauthenticateAccount } from '@colanode/ui/components/auth/reauthenticate-account';
import { ArchivesProvider } from '@colanode/ui/components/nodes/archives-provider';
import { ServerNotice } from '@colanode/ui/components/servers/server-notice';
import { ServerProvider } from '@colanode/ui/components/servers/server-provider';
import { ServerRefusal } from '@colanode/ui/components/servers/server-refusal';
import {
  SyncStatus,
  SyncStatusBar,
} from '@colanode/ui/components/ui/sync-status';
import { WorkspaceLayout } from '@colanode/ui/components/workspaces/workspace-layout';
import { WorkspaceLocationTracker } from '@colanode/ui/components/workspaces/workspace-location-tracker';
import { WorkspaceNotFound } from '@colanode/ui/components/workspaces/workspace-not-found';
import { WorkspaceUnavailable } from '@colanode/ui/components/workspaces/workspace-unavailable';
import { useApp } from '@colanode/ui/contexts/app';
import { PageLinkPreferenceProvider } from '@colanode/ui/contexts/page-link-preference';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { useGroupRoles } from '@colanode/ui/hooks/use-group-roles';
import { useQuery } from '@colanode/ui/hooks/use-query';
import { useRefusedChanges } from '@colanode/ui/hooks/use-refused-changes';

interface WorkspaceProps {
  userId: string;
}

export const Workspace = ({ userId }: WorkspaceProps) => {
  const workspaceQuery = useLiveQuery(
    (q) =>
      q
        .from({ workspaces: collections.workspaces })
        .where(({ workspaces }) => eq(workspaces.userId, userId))
        .select(({ workspaces }) => ({
          userId: workspaces.userId,
          workspaceId: workspaces.workspaceId,
          role: workspaces.role,
          kind: workspaces.kind,
          localAvailable: workspaces.localAvailable,
          accountId: workspaces.accountId,
        }))
        .findOne(),
    [userId]
  );

  const accountQuery = useLiveQuery(
    (q) =>
      q
        .from({ accounts: collections.accounts })
        .where(({ accounts }) =>
          eq(accounts.id, workspaceQuery.data?.accountId)
        )
        .select(({ accounts }) => ({
          id: accounts.id,
          email: accounts.email,
          server: accounts.server,
          token: accounts.token,
          serverInstance: accounts.serverInstance,
          localAvailable: accounts.localAvailable,
        }))
        .findOne(),
    [workspaceQuery.data?.accountId]
  );

  const domain = accountQuery.data?.server;
  const server = useLiveQuery(
    (q) =>
      q
        .from({ servers: collections.servers })
        .where(({ servers }) => eq(servers.domain, domain))
        .findOne(),
    [domain]
  ).data;

  const role = workspaceQuery.data?.role;
  const workspaceId = workspaceQuery.data?.workspaceId;
  const accountId = workspaceQuery.data?.accountId;
  const account = accountQuery.data;

  if (!workspaceId || !accountId || !account || !role) {
    return <WorkspaceNotFound />;
  }
  if (
    workspaceQuery.data?.localAvailable === false ||
    account.localAvailable === false
  ) {
    return <WorkspaceUnavailable />;
  }
  if (!account.token) {
    const reason = getSignedOutReason(account, server?.attributes);
    return (
      <div className="flex min-h-full flex-col">
        {server && reason !== 'expired' ? (
          <PreviousServerAccount
            key={account.id}
            accountId={account.id}
            email={account.email}
            server={server}
            isReplaced={reason === 'replaced'}
          />
        ) : (
          <ReauthenticateAccount
            key={account.id}
            accountId={account.id}
            email={account.email}
            server={account.server}
          />
        )}
        <ServerRefusal domain={account.server} sticky />
        <ServerNotice domain={account.server} sticky />
      </div>
    );
  }

  return (
    <SignedInWorkspace
      userId={userId}
      workspaceId={workspaceId}
      accountId={accountId}
      role={role}
      kind={workspaceQuery.data?.kind}
      server={account.server}
    />
  );
};

const SignedInWorkspace = ({
  userId,
  workspaceId,
  accountId,
  role,
  kind,
  server,
}: {
  userId: string;
  workspaceId: string;
  accountId: string;
  role: WorkspaceRole;
  kind?: WorkspaceKind | null;
  server: string;
}) => {
  const isWeb = useApp().type === 'web';
  const groupRoles = useGroupRoles(userId);
  useRefusedChanges(userId);
  const readMode = useQuery({ type: 'workspace.read-mode', userId });
  if (readMode.isPending) {
    return isWeb ? (
      <SyncStatusBar>
        <SyncStatus connection="checking" workspaceState="opening" />
      </SyncStatusBar>
    ) : (
      <p role="status">Opening workspace…</p>
    );
  }
  const readOnDemand = readMode.data === 'on-demand';

  return (
    <ServerProvider domain={server}>
      <WorkspaceContext.Provider
        value={{
          accountId: accountId,
          workspaceId: workspaceId,
          userId,
          role,
          kind,
          readOnDemand,
          groupRoles,
          collections: collections.workspace(userId),
        }}
      >
        <WorkspaceLocationTracker />
        <PageLinkPreferenceProvider>
          <ArchivesProvider userId={userId}>
            <div className="flex h-full w-full flex-col">
              <div className="min-h-0 flex-1">
                <WorkspaceLayout />
              </div>
              <ServerRefusal domain={server} />
              <ServerNotice domain={server} />
            </div>
          </ArchivesProvider>
        </PageLinkPreferenceProvider>
      </WorkspaceContext.Provider>
    </ServerProvider>
  );
};
