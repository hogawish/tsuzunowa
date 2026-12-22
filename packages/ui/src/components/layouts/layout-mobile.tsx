import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { useMemo } from 'react';

import { AppRouteTheme } from '@colanode/ui/components/app/app-theme-provider';
import { routeTree } from '@colanode/ui/routes';

export const LayoutMobile = () => {
  const router = useMemo(() => {
    return createRouter({
      routeTree,
      context: {},
      history: createMemoryHistory(),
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
    </>
  );
};
