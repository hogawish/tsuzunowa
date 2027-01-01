import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod/v4';

import { AccountStatus, ApiErrorCode } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import {
  findOnlyOwnedWorkspaces,
  resumeAccount,
  retiredAccountIds,
  suspendAccount,
} from '@colanode/server/lib/account-suspension';
import { countSpacesOnlyManagedByAccounts } from '@colanode/server/lib/active-space-admins';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';
import { accountIdSchema } from '@colanode/server/lib/config/administration';
import { readServerOperatorIds } from '@colanode/server/lib/server-operators';

const pageSize = 50;
const accountParams = z.object({ accountId: accountIdSchema });
const denied = {
  code: ApiErrorCode.Forbidden,
  message: 'Server operator access is required.',
};

const contains = (value: string) =>
  `%${value.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;

export const accountSuspensionRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });

  // A POST keeps the names and addresses people search for out of URLs.
  instance.post(
    '/search',
    {
      schema: {
        body: z.object({
          search: z.string().trim().max(200).default(''),
          suspended: z.boolean().default(false),
          after: accountIdSchema.optional(),
        }),
      },
    },
    async (request, reply) => {
      const { search, suspended, after } = request.body;
      const result = await database.transaction().execute(async (tx) => {
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return null;
        const rows = await tx
          .selectFrom('accounts as account')
          .leftJoin('account_suspensions as suspension', (join) =>
            join
              .onRef('suspension.account_id', '=', 'account.id')
              .on('suspension.resumed_at', 'is', null)
          )
          .leftJoin('accounts as actor', 'actor.id', 'suspension.suspended_by')
          .select([
            'account.id',
            'account.name',
            'account.email',
            'account.avatar',
            'account.status',
            'suspension.suspended_at',
            'actor.name as suspended_by_name',
          ])
          .where('account.id', 'not in', retiredAccountIds(tx))
          .$if(search !== '', (query) =>
            query.where((eb) =>
              eb.or([
                eb('account.name', 'ilike', contains(search)),
                eb('account.email', 'ilike', contains(search)),
              ])
            )
          )
          .$if(suspended, (query) =>
            query.where('account.status', '=', AccountStatus.Suspended)
          )
          .$if(!!after, (query) => query.where('account.id', '>', after!))
          .orderBy('account.id')
          .limit(pageSize + 1)
          .execute();
        const page = rows.slice(0, pageSize);
        const accountIds = page.map((row) => row.id);
        const owned = await findOnlyOwnedWorkspaces(tx, accountIds);
        const managed = await countSpacesOnlyManagedByAccounts(tx, accountIds);
        const operators = await readServerOperatorIds(tx);
        const total = await tx
          .selectFrom('accounts')
          .select(
            sql<string>`count(*) filter (where status = ${AccountStatus.Suspended})`.as(
              'suspended'
            )
          )
          .where('id', 'not in', retiredAccountIds(tx))
          .executeTakeFirstOrThrow();
        return {
          items: page.map((row) => ({
            id: row.id,
            name: row.name,
            email: row.email,
            avatar: row.avatar,
            status: row.status,
            suspendedAt: row.suspended_at,
            suspendedBy: row.suspended_by_name,
            isSelf: row.id === request.account.id,
            isOperator: operators.includes(row.id),
            onlyOwnerOf: owned.get(row.id) ?? [],
            // Only the number: an operator may not see every Space.
            onlyAdminOfSpaces: managed.get(row.id) ?? 0,
          })),
          suspendedCount: Number(total.suspended),
          nextCursor: rows.length > pageSize ? page.at(-1)!.id : null,
        };
      });
      return result ?? reply.code(403).send(denied);
    }
  );

  instance.post(
    '/:accountId/suspend',
    {
      schema: {
        params: accountParams,
        body: z.object({ confirmOnlyOwner: z.boolean().optional() }),
      },
    },
    async (request, reply) => {
      const result = await suspendAccount({
        accountId: request.params.accountId,
        actorId: request.account.id,
        confirmOnlyOwner: request.body.confirmOnlyOwner,
      });
      switch (result.type) {
        case 'success':
          return {
            accountId: request.params.accountId,
            suspendedAt: result.suspendedAt,
            alreadySuspended: result.alreadySuspended,
          };
        case 'denied':
          return reply.code(403).send(denied);
        case 'self':
          return reply.code(403).send({
            code: ApiErrorCode.Forbidden,
            message: 'You cannot suspend your own account.',
          });
        case 'last-operator':
          return reply.code(409).send({
            code: ApiErrorCode.Forbidden,
            message: 'The last active server operator cannot be suspended.',
          });
        case 'only-owner':
          return reply.code(409).send({
            code: ApiErrorCode.AccountOnlyOwner,
            message:
              'This person is the only owner of a workspace. Confirm to suspend them anyway.',
            workspaces: result.workspaces,
          });
        case 'not-found':
          return reply.code(404).send({
            code: ApiErrorCode.AccountNotFound,
            message: 'Account not found.',
          });
      }
    }
  );

  instance.post(
    '/:accountId/resume',
    { schema: { params: accountParams } },
    async (request, reply) => {
      const result = await resumeAccount({
        accountId: request.params.accountId,
        actorId: request.account.id,
      });
      if (result.type === 'denied') return reply.code(403).send(denied);
      if (result.type === 'not-suspended')
        return reply.code(409).send({
          code: ApiErrorCode.AccountNotFound,
          message: 'This account is not suspended.',
        });
      if (result.type === 'retired')
        return reply.code(409).send({
          code: ApiErrorCode.Forbidden,
          message:
            'This account was put aside by the account repair command. Undo the repair on the server instead.',
        });
      return { accountId: request.params.accountId };
    }
  );
  done();
};
