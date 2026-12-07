import { createRoute, redirect } from '@tanstack/react-router';

import { WorkspaceGroupsContainer } from '@colanode/ui/components/workspaces/workspace-groups-container';
import { WorkspaceSettingsTab } from '@colanode/ui/components/workspaces/workspace-settings-tab';
import { getWorkspaceUserId } from '@colanode/ui/routes/utils';
import {
  workspaceRoute,
  workspaceMaskRoute,
} from '@colanode/ui/routes/workspace';

export const workspaceGroupsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/groups',
  component: WorkspaceGroupsContainer,
  context: () => {
    return {
      tab: <WorkspaceSettingsTab />,
    };
  },
});

export const workspaceGroupsMaskRoute = createRoute({
  getParentRoute: () => workspaceMaskRoute,
  path: '/groups',
  component: () => null,
  beforeLoad: (ctx) => {
    const userId = getWorkspaceUserId(ctx.params.workspaceId);
    if (userId) {
      throw redirect({
        to: '/workspace/$userId/groups',
        params: { userId },
        replace: true,
      });
    }
  },
});
