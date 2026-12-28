import { FastifyPluginCallback } from 'fastify';

import { agentRoutes } from '@colanode/server/api/agent';
import { agentAdministrationRoutes } from '@colanode/server/api/agent-administration';
import { agentAttachmentRoutes } from '@colanode/server/api/agent-attachments';
import { agentBodyRoutes } from '@colanode/server/api/agent-bodies';
import { agentDatabaseRoutes } from '@colanode/server/api/agent-databases';
import { agentInvitationRoutes } from '@colanode/server/api/agent-invitations';
import { agentProvisioningRoutes } from '@colanode/server/api/agent-provisioning';
import { agentStaticSiteRoutes } from '@colanode/server/api/agent-static-sites';
import { clientRoutes } from '@colanode/server/api/client/routes';
import { configGetRoute } from '@colanode/server/api/config';
import { homeRoute } from '@colanode/server/api/home';
import { config } from '@colanode/server/lib/config';

export const apiRoutes: FastifyPluginCallback = (instance, _, done) => {
  const prefix = config.pathPrefix ? `/${config.pathPrefix}` : '';

  instance.register(homeRoute, { prefix });
  instance.register(configGetRoute, { prefix });
  instance.register(agentAdministrationRoutes, {
    prefix: `${prefix}/agent/v1/administration`,
  });
  instance.register(agentRoutes, { prefix: `${prefix}/agent/v1` });
  instance.register(agentProvisioningRoutes, { prefix: `${prefix}/agent/v1` });
  instance.register(agentAttachmentRoutes, { prefix: `${prefix}/agent/v1` });
  instance.register(agentBodyRoutes, { prefix: `${prefix}/agent/v1` });
  instance.register(agentDatabaseRoutes, { prefix: `${prefix}/agent/v1` });
  instance.register(agentStaticSiteRoutes, { prefix: `${prefix}/agent/v1` });
  instance.register(agentInvitationRoutes, {
    prefix: `${prefix}/agent/v1/administration`,
  });
  instance.register(clientRoutes, { prefix: `${prefix}/client/v1` });

  done();
};
