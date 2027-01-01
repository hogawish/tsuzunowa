import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  BODY_FORM,
  browserStoragePolicySchema,
  build,
  ServerConfig,
  serverConfigSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { readServerInstanceId } from '@colanode/server/lib/server-instance';
import { isAwaitingSetup } from '@colanode/server/lib/server-setup-state';
import {
  startUrl,
  webOrigin,
} from '@colanode/server/lib/sign-in-provider/address';
import { readActiveProvider } from '@colanode/server/lib/sign-in-provider/settings';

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
      const provider = await readActiveProvider();
      const browserStorage = await database
        .selectFrom('server_browser_storage')
        .select(['policy', 'version'])
        .where('id', '=', 1)
        .executeTakeFirstOrThrow();
      const policy = browserStoragePolicySchema.safeParse(
        browserStorage.policy
      ).data;
      const output: ServerConfig = {
        appearance: await database
          .selectFrom('server_appearance')
          .select(['theme', 'version'])
          .where('id', '=', 1)
          .executeTakeFirstOrThrow(),
        browserStorage: policy && {
          ...policy,
          version: browserStorage.version,
        },
        notice: await database
          .selectFrom('server_notice')
          .select(['message', 'tone', 'version'])
          .where('id', '=', 1)
          .executeTakeFirstOrThrow(),
        instanceId: await readServerInstanceId(),
        name: config.name,
        avatar: config.avatar ?? '',
        version: build.version,
        sha: build.sha,
        ip: request.client.ip,
        pathPrefix: config.pathPrefix,
        // Left out once people can sign in, which is nearly always.
        awaitingSetup: (await isAwaitingSetup()) || undefined,
        bodySearch: true,
        workspaceBrowse: true,
        scopedDocumentSync: config.scopedDocumentSync,
        chatEnabled: config.chat.enabled,
        cachedNodeAccess: true,
        nodeStates: true,
        filesOnOpen: true,
        archives: true,
        trashDays: config.trash.days || undefined,
        bodyForm: BODY_FORM,
        nodeCheck: true,
        integrations: config.integrations?.bridge
          ? { bridge: { baseUrl: config.integrations.bridge.baseUrl } }
          : undefined,
        desktopApp: config.desktopApp,
        account: {
          google: config.account.google.enabled
            ? {
                enabled: config.account.google.enabled,
                clientId: config.account.google.clientId,
              }
            : {
                enabled: false,
              },
          provider: provider
            ? {
                name: provider.settings.name,
                startUrl: startUrl(),
                webOrigin: webOrigin(),
                otherWays: provider.settings.required !== 'everyone',
              }
            : undefined,
        },
      };

      return output;
    },
  });

  done();
};
