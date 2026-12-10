import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { AccountStatus, ApiErrorCode } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { accountIdSchema } from '@colanode/server/lib/config/administration';
import {
  canManageWorkspaceCreation,
  readWorkspaceCreationGrant,
  setWorkspaceCreationGrant,
} from '@colanode/server/lib/creation-policy';

const pageSize = 25;
const auditCursorSchema = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .refine((value) => value.length < 19 || value <= '9223372036854775807');

export const workspaceCreationGrantRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('preHandler', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!(await canManageWorkspaceCreation(request.account.id))) {
      return reply.code(403).send({
        code: ApiErrorCode.Forbidden,
        message: 'Server operator access is required.',
      });
    }
  });

  instance.get(
    '/',
    {
      schema: { querystring: z.object({ cursor: accountIdSchema.optional() }) },
    },
    async (request) => {
      const { cursor } = request.query;
      // Select the latest entry before filtering out revoked accounts.
      const latest = database
        .selectFrom('workspace_creation_audit')
        .distinctOn('target_account_id')
        .select(['target_account_id', 'allowed', 'changed_by', 'changed_at'])
        .$if(cursor !== undefined, (query) =>
          query.where('target_account_id', '>', cursor!)
        )
        .orderBy('target_account_id', 'asc')
        .orderBy('sequence', 'desc');

      const rows = await database
        .selectFrom(latest.as('grant'))
        .innerJoin(
          'accounts as account',
          'account.id',
          'grant.target_account_id'
        )
        .select([
          'account.id as accountId',
          'account.name',
          'account.email',
          'account.status',
          'grant.allowed',
          'grant.changed_by as changedBy',
          'grant.changed_at as changedAt',
        ])
        .where('grant.allowed', '=', true)
        .orderBy('grant.target_account_id', 'asc')
        .limit(pageSize + 1)
        .execute();
      const items = rows.slice(0, pageSize).map(({ status, ...grant }) => ({
        ...grant,
        active: status === AccountStatus.Active,
      }));
      return {
        items,
        nextCursor: rows.length > pageSize ? items.at(-1)!.accountId : null,
      };
    }
  );

  instance.get(
    '/:accountId/audit',
    {
      schema: {
        params: z.object({ accountId: accountIdSchema }),
        querystring: z.object({ cursor: auditCursorSchema.optional() }),
      },
    },
    async (request) => {
      const { cursor } = request.query;
      const rows = await database
        .selectFrom('workspace_creation_audit as audit')
        .leftJoin('accounts as actor', 'actor.id', 'audit.changed_by')
        .select([
          'audit.sequence',
          'audit.allowed',
          'audit.changed_by as changedBy',
          'audit.changed_at as changedAt',
          'actor.name as actorName',
        ])
        .where('audit.target_account_id', '=', request.params.accountId)
        .$if(cursor !== undefined, (query) =>
          query.where('audit.sequence', '<', cursor!)
        )
        .orderBy('audit.sequence', 'desc')
        .limit(pageSize + 1)
        .execute();
      const items = rows.slice(0, pageSize);
      return {
        items,
        nextCursor: rows.length > pageSize ? items.at(-1)!.sequence : null,
      };
    }
  );

  instance.post(
    '/lookup',
    { schema: { body: z.strictObject({ email: z.email().max(256) }) } },
    async (request, reply) => {
      const account = await database
        .selectFrom('accounts')
        .select(['id', 'name', 'email', 'status'])
        .where('email', '=', request.body.email.toLowerCase())
        .executeTakeFirst();
      if (!account) {
        return reply.code(404).send({
          code: ApiErrorCode.AccountNotFound,
          message: 'Account not found.',
        });
      }
      return {
        accountId: account.id,
        name: account.name,
        email: account.email,
        active: account.status === AccountStatus.Active,
        ...(await readWorkspaceCreationGrant(account.id)),
      };
    }
  );

  instance.put(
    '/:accountId',
    {
      schema: {
        params: z.object({ accountId: accountIdSchema }),
        body: z.strictObject({ allowed: z.boolean() }),
      },
    },
    async (request, reply) => {
      const { accountId } = request.params;
      const result = await setWorkspaceCreationGrant(
        request.account.id,
        accountId,
        request.body.allowed
      );
      if (result.type === 'missing') {
        return reply.code(404).send({
          code: ApiErrorCode.AccountNotFound,
          message: 'Account not found.',
        });
      }
      if (result.type === 'inactive') {
        return reply.code(409).send({
          code: ApiErrorCode.Forbidden,
          message: 'The account must be active to receive this permission.',
        });
      }
      return { accountId, ...result.grant };
    }
  );

  done();
};
