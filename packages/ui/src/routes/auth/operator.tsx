import { createRoute } from '@tanstack/react-router';

import { OperatorLink } from '@colanode/ui/components/auth/operator-link';
import { rootRoute } from '@colanode/ui/routes/root';

export const operatorLinkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/auth/operator',
  component: OperatorLink,
});
