import { createRoute, redirect } from '@tanstack/react-router';

import { IntegrationsContainer } from '@colanode/ui/components/app/integrations-container';
import { TabItem } from '@colanode/ui/components/layouts/tabs/tab-item';
import { defaultIcons } from '@colanode/ui/lib/assets';
import { getWorkspaceUserId } from '@colanode/ui/routes/utils';
import {
  workspaceRoute,
  workspaceMaskRoute,
} from '@colanode/ui/routes/workspace';

export const integrationsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/integrations',
  component: IntegrationsContainer,
  context: () => ({
    tab: (
      <TabItem
        id="integrations"
        avatar={defaultIcons.apps}
        name="Integrations"
      />
    ),
  }),
});

export const integrationsMaskRoute = createRoute({
  getParentRoute: () => workspaceMaskRoute,
  path: '/integrations',
  component: () => null,
  beforeLoad: (ctx) => {
    const userId = getWorkspaceUserId(ctx.params.workspaceId);
    if (userId)
      throw redirect({
        to: '/workspace/$userId/integrations',
        params: { userId },
        replace: true,
      });
  },
});
