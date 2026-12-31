import { createRoute, redirect } from '@tanstack/react-router';

import { collections } from '@colanode/ui/collections';
import { WorkspaceUnavailable } from '@colanode/ui/components/workspaces/workspace-unavailable';
import { rootRoute } from '@colanode/ui/routes/root';
import { getDefaultWorkspaceUserId } from '@colanode/ui/routes/utils';

export const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: () => (
    <WorkspaceUnavailable
      all
      canContinue={collections.accounts
        .map((account) => account)
        .some((account) => account.localAvailable !== false && !!account.token)}
    />
  ),
  beforeLoad: () => {
    const defaultWorkspaceUserId = getDefaultWorkspaceUserId();
    if (defaultWorkspaceUserId) {
      throw redirect({
        to: '/workspace/$userId/home',
        params: { userId: defaultWorkspaceUserId },
        replace: true,
      });
    }

    if (
      collections.workspaces
        .map((workspace) => workspace)
        .some((workspace) => workspace.localAvailable === false)
    )
      return;

    const isSignedIn = collections.accounts
      .map((account) => account)
      .some((account) => account.localAvailable !== false && !!account.token);
    throw redirect({
      to: isSignedIn ? '/create' : '/auth/login',
      replace: true,
    });
  },
});
