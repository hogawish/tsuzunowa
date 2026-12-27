import { createRoute, redirect } from '@tanstack/react-router';

import { BrowserStorageContainer } from '@colanode/ui/components/app/browser-storage-container';
import { BrowserStorageTab } from '@colanode/ui/components/app/browser-storage-tab';
import { getWorkspaceUserId } from '@colanode/ui/routes/utils';
import {
  workspaceMaskRoute,
  workspaceRoute,
} from '@colanode/ui/routes/workspace';

export const browserStorageRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/storage',
  component: BrowserStorageContainer,
  context: () => {
    return {
      tab: <BrowserStorageTab />,
    };
  },
});

export const browserStorageMaskRoute = createRoute({
  getParentRoute: () => workspaceMaskRoute,
  path: '/storage',
  component: () => null,
  beforeLoad: (ctx) => {
    const userId = getWorkspaceUserId(ctx.params.workspaceId);
    if (userId) {
      throw redirect({
        to: '/workspace/$userId/storage',
        params: { userId },
        replace: true,
      });
    }
  },
});
