import { createRoute } from '@tanstack/react-router';

import { ServerSetup } from '@colanode/ui/components/auth/server-setup';
import { rootRoute } from '@colanode/ui/routes/root';

export const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/setup',
  component: ServerSetup,
});
