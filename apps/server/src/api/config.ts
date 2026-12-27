import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import { build, ServerConfig, serverConfigSchema } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';

export const configGetRoute: FastifyPluginCallbackZod = (instance, _, done) => {
  instance.route({
    method: 'GET',
    url: '/config',
    schema: {
      response: {
        200: serverConfigSchema,
      },
    },
    handler: async (request) => {
      const output: ServerConfig = {
        appearance: await database
          .selectFrom('server_appearance')
          .select(['theme', 'version'])
          .where('id', '=', 1)
          .executeTakeFirstOrThrow(),
        notice: await database
          .selectFrom('server_notice')
          .select(['message', 'tone', 'version'])
          .where('id', '=', 1)
          .executeTakeFirstOrThrow(),
        name: config.name,
        avatar: config.avatar ?? '',
        version: build.version,
        sha: build.sha,
        ip: request.client.ip,
        pathPrefix: config.pathPrefix,
        bodySearch: true,
        workspaceBrowse: true,
        scopedDocumentSync: config.scopedDocumentSync,
        chatEnabled: config.chat.enabled,
        cachedNodeAccess: true,
        nodeStates: true,
        filesOnOpen: true,
        archives: true,
        integrations: config.integrations?.bridge
          ? { bridge: { baseUrl: config.integrations.bridge.baseUrl } }
          : undefined,
        account: {
          google: config.account.google.enabled
            ? {
                enabled: config.account.google.enabled,
                clientId: config.account.google.clientId,
              }
            : {
                enabled: false,
              },
        },
      };

      return output;
    },
  });

  done();
};
