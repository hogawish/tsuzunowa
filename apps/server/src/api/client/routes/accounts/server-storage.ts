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
import { linkExternalStorage } from '@colanode/server/lib/storage/external/link';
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

  instance.post(
    '/storages/:storageId/register',
    { schema: { params: z.looseObject({ storageId: z.string().max(40) }) } },
    async (request, reply) => {
      const { storageId } = request.params;
      if (!externalStorages.has(storageId))
        return refuse(
          reply,
          404,
          'The server configuration has no such storage that files can be moved to.'
        );
      try {
        await linkExternalStorage(storageId);
        return { success: true };
      } catch (error) {
        const code = failureName(error);
        logger.warn(
          { storageId, storageError: code },
          'An external storage could not be registered'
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
