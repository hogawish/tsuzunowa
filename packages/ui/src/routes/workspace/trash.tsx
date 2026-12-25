import { createRoute, redirect } from '@tanstack/react-router';

import { TabItem } from '@colanode/ui/components/layouts/tabs/tab-item';
import { LibraryTrash } from '@colanode/ui/components/libraries/library-trash';
import { defaultIcons } from '@colanode/ui/lib/assets';
import { getWorkspaceUserId } from '@colanode/ui/routes/utils';
import {
  workspaceMaskRoute,
  workspaceRoute,
} from '@colanode/ui/routes/workspace';

export const libraryTrashRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/trash',
  component: LibraryTrash,
  context: () => {
    return {
      tab: <TabItem id="trash" avatar={defaultIcons.storage} name="Trash" />,
    };
  },
});

export const libraryTrashMaskRoute = createRoute({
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
