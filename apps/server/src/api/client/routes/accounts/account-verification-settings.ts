import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import { ApiErrorCode } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { effectiveAccountVerificationMode } from '@colanode/server/lib/account-verification';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';
import { config } from '@colanode/server/lib/config';
import { accountVerificationTypeSchema } from '@colanode/server/lib/config/account';

const denied = {
  code: ApiErrorCode.Forbidden,
  message: 'Server operator access is required.',
};
const pageSize = 50;

export const accountVerificationSettingsRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  instance.get(
    '/',
    {
      schema: {
        querystring: z.object({
          before: z.coerce.number().int().positive().optional(),
        }),
      },
    },
    async (request, reply) => {
      const result = await database.transaction().execute(async (tx) => {
        const setting = await tx
          .selectFrom('account_verification_settings')
          .selectAll()
          .where('id', '=', 1)
          .forShare()
          .executeTakeFirstOrThrow();
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return null;
        const history = await tx
          .selectFrom('account_verification_settings_audit as audit')
          .leftJoin('accounts as actor', 'actor.id', 'audit.actor_account_id')
          .select([
            'audit.version',
            'audit.previous_mode',
            'audit.new_mode',
            'audit.actor_account_id',
            'actor.name as actor_name',
            'audit.changed_at',
          ])
          .$if(request.query.before !== undefined, (q) =>
            q.where('audit.version', '<', request.query.before!)
          )
          .orderBy('audit.version', 'desc')
          .limit(pageSize + 1)
          .execute();
        return {
          mode: effectiveAccountVerificationMode(setting.mode),
          version: setting.version,
          source: setting.mode === null ? 'configuration' : 'database',
          emailAvailable: config.email.enabled,
          history: history.slice(0, pageSize),
          nextCursor:
            history.length > pageSize ? history[pageSize - 1]!.version : null,
        };
      });
      return result ?? reply.code(403).send(denied);
    }
  );
  instance.patch(
    '/',
    {
      schema: {
        body: z.object({
          mode: accountVerificationTypeSchema,
          expectedVersion: z.number().int().nonnegative(),
        }),
      },
    },
    async (request, reply) => {
      const { mode, expectedVersion } = request.body;
      const result = await database.transaction().execute(async (tx) => {
        const setting = await tx
          .selectFrom('account_verification_settings')
          .selectAll()
          .where('id', '=', 1)
          .forUpdate()
          .executeTakeFirstOrThrow();
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return 'denied' as const;
        const previousMode = effectiveAccountVerificationMode(setting.mode);
        if (setting.version !== expectedVersion) return 'stale' as const;
        if (mode === previousMode) return { mode, version: setting.version };
        if (mode === 'email' && !config.email.enabled)
          return 'email-unavailable' as const;
        const changedAt = new Date();
        const version = setting.version + 1;
        await tx
          .updateTable('account_verification_settings')
          .set({ mode, version })
          .where('id', '=', 1)
          .execute();
        await tx
          .insertInto('account_verification_settings_audit')
          .values({
            version,
            previous_mode: previousMode,
            new_mode: mode,
            actor_account_id: request.account.id,
            changed_at: changedAt,
          })
          .execute();
        return { mode, version };
      });
      if (result === 'denied') return reply.code(403).send(denied);
      if (result === 'stale')
        return reply.code(409).send({
          code: ApiErrorCode.Unknown,
          message: 'The verification mode changed. Refresh and choose again.',
        });
      if (result === 'email-unavailable')
        return reply.code(409).send({
          code: ApiErrorCode.Unknown,
          message:
            'Configure email delivery on the server before selecting email verification.',
        });
      return result;
    }
  );
  done();
};
