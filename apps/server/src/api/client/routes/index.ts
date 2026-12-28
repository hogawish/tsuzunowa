import { FastifyPluginCallback } from 'fastify';

import { accountRoutes } from '@colanode/server/api/client/routes/accounts';
import { authRoutes } from '@colanode/server/api/client/routes/auth';
import { avatarRoutes } from '@colanode/server/api/client/routes/avatars';
import { socketRoutes } from '@colanode/server/api/client/routes/sockets';
import { staticSiteRoutes } from '@colanode/server/api/client/routes/static-sites';
import { workspaceRoutes } from '@colanode/server/api/client/routes/workspaces';
import { installHttpTraffic } from '@colanode/server/lib/usage/traffic';

export const clientRoutes: FastifyPluginCallback = (instance, _, done) => {
  installHttpTraffic(instance);
  instance.register(socketRoutes, { prefix: '/sockets' });
  instance.register(accountRoutes, { prefix: '/accounts' });
  instance.register(authRoutes, { prefix: '/auth' });
  instance.register(avatarRoutes, { prefix: '/avatars' });
  instance.register(staticSiteRoutes, { prefix: '/static-sites' });
  instance.register(workspaceRoutes, { prefix: '/workspaces' });

  done();
};
