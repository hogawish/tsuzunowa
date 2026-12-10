import { createRoute, redirect } from '@tanstack/react-router';

import { WorkspaceHomeContainer } from '@colanode/ui/components/workspaces/workspace-home-container';
import { WorkspaceBrowseHome } from '@colanode/ui/components/workspaces/workspace-browse';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { getWorkspaceUserId } from '@colanode/ui/routes/utils';
import {
  workspaceMaskRoute,
  workspaceRoute,
} from '@colanode/ui/routes/workspace';

export const workspaceHomeRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/home',
  component: () => {
    const { readOnDemand } = useWorkspace();
    return readOnDemand ? <WorkspaceBrowseHome /> : <WorkspaceHomeContainer />;
  },
});

export const workspaceHomeMaskRoute = createRoute({
  getParentRoute: () => workspaceMaskRoute,
  path: '/home',
  component: () => null,
  beforeLoad: (ctx) => {
    const userId = getWorkspaceUserId(ctx.params.workspaceId);
    if (userId) {
      throw redirect({
        to: '/workspace/$userId/home',
        params: { userId },
        replace: true,
        hash: ctx.location.hash,
        mask: {
          to: '/$workspaceId/home',
          params: { workspaceId: ctx.params.workspaceId },
          hash: ctx.location.hash,
        },
      });
    }
  },
});
