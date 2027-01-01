import { createRoute, redirect } from '@tanstack/react-router';

import { TabItem } from '@colanode/ui/components/layouts/tabs/tab-item';
import { TrashContainer } from '@colanode/ui/components/trash/trash-container';
import { defaultIcons } from '@colanode/ui/lib/assets';
import { getWorkspaceUserId } from '@colanode/ui/routes/utils';
import {
  workspaceRoute,
  workspaceMaskRoute,
} from '@colanode/ui/routes/workspace';

export const workspaceTrashRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/trash',
  component: TrashContainer,
  context: () => {
    return {
      tab: <TabItem id="trash" avatar={defaultIcons.trash} name="Trash" />,
    };
  },
});

export const workspaceTrashMaskRoute = createRoute({
  getParentRoute: () => workspaceMaskRoute,
  path: '/trash',
  component: () => null,
  beforeLoad: (ctx) => {
    const userId = getWorkspaceUserId(ctx.params.workspaceId);
    if (userId) {
      throw redirect({
        to: '/workspace/$userId/trash',
        params: { userId },
        replace: true,
      });
    }
  },
});
