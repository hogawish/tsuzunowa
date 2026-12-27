import type { FastifyReply } from 'fastify';
import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  serverStorageId,
  storageRulesSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';
import { createLogger } from '@colanode/server/lib/logger';
import { externalStorages } from '@colanode/server/lib/storage/external';
import {
  confirmStorageWriter,
  linkExternalStorage,
} from '@colanode/server/lib/storage/external/link';
import {
  previewStorageRules,
  readStorageOverview,
} from '@colanode/server/lib/storage/external/overview';
import { saveStorageSettings } from '@colanode/server/lib/storage/external/settings';
import { failureName } from '@colanode/server/lib/storage/read-failure';

const logger = createLogger('server:storage:administration');

// What the storage itself says can hold addresses, so only these are passed on.
const linkProblems: Record<string, string> = {
  ALREADY_LINKED: 'This storage is already registered.',
  LINKED_TO_ANOTHER_SERVER:
    'This storage already belongs to a Tsuzunowa server. Use an empty place that no other server uses.',
  NO_IDENTITY_DIRECTORY:
    'Set storage.transfer.identityDirectory in the server configuration first.',
  IDENTITY_NOT_KEPT:
    'The identity directory of this server does not keep files as they are. Use another disk for it.',
  NOT_LINKED: 'This storage is not registered yet.',
  STORAGE_NOT_CONNECTED:
    'The mark of this server is not there. If it is a file server, it may not be mounted.',
  NUMBER_IS_BEHIND:
    'Another server has changed this storage since the database of this one was copied. This server does not know everything that is in it, so it can only read.',
  NUMBER_IS_TAKEN:
    'Another server is changing this storage right now. Stop that server first.',
  NO_EXCLUSIVE_CREATE:
    'This storage replaces files that it is told to keep, so two servers could not be told apart. It cannot be used.',
};

const refuse = (
  reply: FastifyReply,
  status: 400 | 404 | 409,
  message: string
) => reply.code(status).send({ code: ApiErrorCode.Unknown, message });

export const serverStorageRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('preHandler', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const allowed = await database
      .transaction()
      .execute((tx) => canDelegateManagement(tx, request.account.id, null));
    if (!allowed)
      return reply.code(403).send({
        code: ApiErrorCode.Forbidden,
        message: 'Server operator access is required.',
      });
  });

  instance.get('/', readStorageOverview);

  instance.post(
    '/preview',
    { schema: { body: z.strictObject({ rules: storageRulesSchema }) } },
    (request) => previewStorageRules(request.body.rules)
  );

  instance.patch(
    '/',
    {
      schema: {
        body: z.strictObject({
          enabled: z.boolean(),
          rules: storageRulesSchema,
          expectedVersion: z.number().int().nonnegative(),
        }),
      },
    },
    async (request, reply) => {
      const { enabled, rules, expectedVersion } = request.body;
      const links = await database
        .selectFrom('storage_links')
        .select('storage_id')
        .execute();
      const usable = new Set([
        serverStorageId,
        ...links
          .map((link) => link.storage_id)
          .filter((id) => externalStorages.has(id)),
      ]);
      // Switching off always works, whatever became of the storages.
      if (enabled && rules.some((rule) => !usable.has(rule.storageId)))
        return refuse(
          reply,
          400,
          'A rule names a storage that is not registered. Register it first.'
        );
      const saved = await saveStorageSettings(
        { enabled, rules, version: expectedVersion },
        request.account.id
      );
      if (!saved)
        return refuse(
          reply,
          409,
          'Someone else changed these settings. Review them and try again.'
        );
      return { success: true };
    }
  );

  // Registering an empty storage, and saying that this server is the one that
  // changes it, which takes that right from the server that had it.
  for (const [action, work] of [
    ['register', linkExternalStorage],
    ['confirm', confirmStorageWriter],
  ] as const)
    instance.post(
      `/storages/:storageId/${action}`,
      { schema: { params: z.looseObject({ storageId: z.string().max(40) }) } },
      async (request, reply) => {
        const { storageId } = request.params;
        if (!externalStorages.has(storageId))
          return refuse(
            reply,
            404,
            'The server configuration has no such storage that files can be moved to.'
          );
        const details = { storageId, action, accountId: request.account.id };
        try {
          await work(storageId);
          logger.info(details, 'An external storage was set up');
          return { success: true };
        } catch (error) {
          const code = failureName(error);
          logger.warn(
            { ...details, storageError: code },
            'An external storage could not be set up'
          );
          return refuse(
            reply,
            409,
            linkProblems[code] ??
              `The storage could not be written to (${code}). Check that it is there and that the server may write to it.`
          );
        }
      }
    );

  done();
};
