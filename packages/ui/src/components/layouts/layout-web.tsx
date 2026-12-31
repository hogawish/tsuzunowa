import {
  createBrowserHistory,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { useMemo } from 'react';

import { AppShell } from '@colanode/ui/components/app/app-shell';
import { AppRouteTheme } from '@colanode/ui/components/app/app-theme-provider';
import { WorkspaceMoves } from '@colanode/ui/components/workspaces/workspace-moves';
import { routeTree } from '@colanode/ui/routes';
import { routeMasks } from '@colanode/ui/routes/masks';

export const LayoutWeb = () => {
  const router = useMemo(() => {
    return createRouter({
      routeTree,
      routeMasks: routeMasks,
      context: {},
      history: createBrowserHistory(),
      defaultPreload: 'intent',
      scrollRestoration: true,
      defaultStructuralSharing: true,
      defaultPreloadStaleTime: 0,
    });
  }, []);

  return (
    <>
      <AppRouteTheme activeRouter={router} />
      <RouterProvider router={router} />
      <WorkspaceMoves />
      <AppShell router={router} />
    </>
  );
};
