import { eq, useLiveQuery } from '@tanstack/react-db';
import { createRoute, redirect } from '@tanstack/react-router';

import { collections } from '@colanode/ui/collections';
import { buildMetadataKey } from '@colanode/ui/collections/metadata';
import { ServerNotice } from '@colanode/ui/components/servers/server-notice';
import { ServerRefusal } from '@colanode/ui/components/servers/server-refusal';
import { WorkspaceCreate } from '@colanode/ui/components/workspaces/workspace-create';
import { WorkspaceCreateTab } from '@colanode/ui/components/workspaces/workspace-create-tab';
import { rootRoute } from '@colanode/ui/routes/root';

const Component = () => {
  const { accountId } = workspaceCreateRoute.useLoaderData();
  const account = useLiveQuery(
    (q) =>
      q
        .from({ accounts: collections.accounts })
        .where(({ accounts }) => eq(accounts.id, accountId))
        .select(({ accounts }) => ({ server: accounts.server }))
        .findOne(),
    [accountId]
  ).data;
  return (
    <div className="flex min-h-full flex-col">
      <div className="flex-1">
        <WorkspaceCreate accountId={accountId} />
      </div>
      <ServerRefusal domain={account?.server} sticky />
      <ServerNotice domain={account?.server} sticky />
    </div>
  );
};

export const workspaceCreateRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/create',
  component: Component,
  beforeLoad: () => {
    if (
      !collections.accounts
        .map((account) => account)
        .some((account) => account.localAvailable !== false && account.token)
    ) {
      throw redirect({ to: '/auth/login', replace: true });
    }
  },
  loader: () => {
    const accounts = collections.accounts
      .map((account) => account)
      .filter((account) => account.localAvailable !== false && account.token);
    const workspaces = collections.workspaces.map((workspace) => workspace);

    const metadataKey = buildMetadataKey('app', 'workspace');
    const metadataValue = collections.metadata.get(metadataKey)?.value;
    if (metadataValue) {
      const userId = JSON.parse(metadataValue) as string;
      const workspace = workspaces.find(
        (workspace) => workspace.userId === userId
      );

      if (
        workspace &&
        accounts.some((account) => account.id === workspace.accountId)
      ) {
        return {
          accountId: workspace.accountId,
        };
      }
    }

    const firstAccount = accounts[0];
    if (firstAccount) {
      return {
        accountId: firstAccount.id,
      };
    }

    // this should never happen
    throw new Error('No accounts found');
  },
  context: () => {
    return {
      tab: <WorkspaceCreateTab />,
    };
  },
});
