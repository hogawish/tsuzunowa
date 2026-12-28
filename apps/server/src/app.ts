import fastifyWebsocket from '@fastify/websocket';
import { fastify } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';

import { apiRoutes } from '@colanode/server/api';
import { clientDecorator } from '@colanode/server/api/client/plugins/client';
import { corsPlugin } from '@colanode/server/api/client/plugins/cors';
import { errorHandler } from '@colanode/server/api/client/plugins/error-handler';
import { ipRestrictionGuard } from '@colanode/server/api/client/plugins/ip-restriction';
import { startAccessHistory } from '@colanode/server/lib/access-monitor/retention';
import { config } from '@colanode/server/lib/config';
import { startDocumentHistoryRetention } from '@colanode/server/lib/document-history-retention';
import { createLogger } from '@colanode/server/lib/logger';
import { startKeptSiteSweep } from '@colanode/server/lib/static-site/kept';
import { startStorageTransfers } from '@colanode/server/lib/storage/external/service';
import { countAccepted } from '@colanode/server/lib/usage/readings';
import { startUsageHistory } from '@colanode/server/lib/usage/service';
import { socketService } from '@colanode/server/services/socket-service';

const logger = createLogger('server:app');

export const initApp = () => {
  const server = fastify({
    bodyLimit: 10 * 1024 * 1024, // 10MB
    trustProxy: config.trustedProxies ?? true,
  });

  if (!config.trustedProxies) {
    logger.warn(
      'trustedProxies is not configured, so the client address reported by any peer is accepted. List the reverse proxies in front of this server to enforce per-address limits.'
    );
  }

  const stopUsageHistory = startUsageHistory({
    connected: () => socketService.count(),
    traffic: countAccepted(server.server),
  });
  const stopDocumentHistoryRetention = startDocumentHistoryRetention();
  const stopAccessHistory = startAccessHistory();
  const stopKeptSiteSweep = startKeptSiteSweep();
  const stopStorageTransfers = startStorageTransfers();
  server.addHook('onClose', async () => {
    await Promise.all([
      stopUsageHistory(),
      stopDocumentHistoryRetention(),
      stopAccessHistory(),
      stopKeptSiteSweep(),
      stopStorageTransfers(),
    ]);
  });
  server.register(errorHandler);

  server.setSerializerCompiler(serializerCompiler);
  server.setValidatorCompiler(validatorCompiler);

  server.register(corsPlugin);
  server.register(fastifyWebsocket);
  server.register(clientDecorator);
  server.register(ipRestrictionGuard);
  server.register(apiRoutes);

  server.listen({ port: 3000, host: '0.0.0.0' }, (err, address) => {
    if (err) {
      logger.error(err, 'Failed to start server');
      process.exit(1);
    }

    const path = config.pathPrefix ? `/${config.pathPrefix}` : '';
    logger.info(`Server is running at ${address}${path}`);
  });
};
