import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod/v4';

import { AccountStatus, ApiErrorCode, UserStatus } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import {
  publishMemberNameUpdates,
  syncAccountMemberNames,
} from '@colanode/server/lib/accounts';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';
import { readAccountVerificationMode } from '@colanode/server/lib/account-verification';
import { accountIdSchema } from '@colanode/server/lib/config/administration';
import { eventBus } from '@colanode/server/lib/event-bus';

const pageSize = 50;
const cursor = z.object({ after: accountIdSchema.optional() });
const historyCursor = z.object({
  after: z
    .string()
    .regex(/^[1-9]\d{0,18}$/)
    .refine((value) => value.length < 19 || value <= '9223372036854775807')
    .optional(),
});
const denied = {
  code: ApiErrorCode.Forbidden,
  message: 'Server operator access is required.',
};
const approvalUnavailable = {
  code: ApiErrorCode.AccountPendingVerification,
  message:
    'Only registered, unverified accounts in manual verification mode may be approved.',
};

function awaitingApproval(tx: Transaction<DatabaseSchema>) {
  return tx
    .selectFrom('accounts')
    .where('status', '=', AccountStatus.Unverified)
    .where((eb) =>
      eb.or([
        eb('password', 'is not', null),
        sql<boolean>`coalesce(attributes->>'googleId', '') <> ''`,
        eb.exists(
          eb
            .selectFrom('account_identities')
            .select('account_id')
            .whereRef('account_id', '=', 'accounts.id')
        ),
      ])
    );
}

export const accountApprovalRoutes: FastifyPluginCallbackZod = (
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
    { schema: { querystring: cursor } },
    async (request, reply) => {
      const result = await database.transaction().execute(async (tx) => {
        const enabled = (await readAccountVerificationMode(tx)) === 'manual';
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return null;
        if (!enabled) return { enabled, count: 0, items: [], nextCursor: null };
        const query = awaitingApproval(tx);
        const total = await query
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow();
        const rows = await query
          .select(['id', 'name', 'email', 'created_at', 'updated_at'])
          .$if(!!request.query.after, (q) =>
            q.where('id', '>', request.query.after!)
          )
          .orderBy('id')
          .limit(pageSize + 1)
          .execute();
        const items = rows.slice(0, pageSize);
        const memberships = items.length
          ? await tx
              .selectFrom('users as member')
              .innerJoin(
                'workspaces as workspace',
                'workspace.id',
                'member.workspace_id'
              )
              .select([
                'member.account_id',
                'member.role',
                'workspace.id as workspaceId',
                'workspace.name',
              ])
              .where(
                'member.account_id',
                'in',
                items.map((item) => item.id)
              )
              .where('member.status', '=', UserStatus.Active)
              .where('member.role', '!=', 'none')
              .orderBy('workspace.name')
              .execute()
          : [];
        const registered = items.map((item) => ({
          ...item,
          memberships: memberships
            .filter((member) => member.account_id === item.id)
            .map(({ workspaceId, name, role }) => ({
              workspaceId,
              name,
              role,
            })),
        }));
        return {
          enabled,
          count: Number(total.count),
          items: registered,
          nextCursor: rows.length > pageSize ? items.at(-1)!.id : null,
        };
      });
      return result ?? reply.code(403).send(denied);
    }
  );

  instance.get(
    '/history',
    { schema: { querystring: historyCursor } },
    async (request, reply) => {
      const result = await database.transaction().execute(async (tx) => {
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return null;
        const rows = await tx
          .selectFrom('account_approval_audit as audit')
          .leftJoin(
            'accounts as target',
            'target.id',
            'audit.target_account_id'
          )
          .leftJoin('accounts as actor', 'actor.id', 'audit.approved_by')
          .select([
            'audit.sequence',
            'audit.target_account_id',
            'audit.approved_by',
            'audit.approved_at',
            'target.name as target_name',
            'actor.name as actor_name',
          ])
          .$if(!!request.query.after, (q) =>
            q.where('audit.sequence', '<', request.query.after!)
          )
          .orderBy('audit.sequence', 'desc')
          .limit(pageSize + 1)
          .execute();
        const items = rows.slice(0, pageSize);
        return {
          items,
          nextCursor: rows.length > pageSize ? items.at(-1)!.sequence : null,
        };
      });
      return result ?? reply.code(403).send(denied);
    }
  );

  instance.post(
    '/:accountId/approve',
    { schema: { params: z.object({ accountId: accountIdSchema }) } },
    async (request, reply) => {
      const actor = request.account.id;
      const accountId = request.params.accountId;
      const outcome = await database.transaction().execute(async (tx) => {
        const mode = await readAccountVerificationMode(tx);
        if (!(await canDelegateManagement(tx, actor, null)))
          return { type: 'denied' } as const;
        if (mode !== 'manual') return { type: 'unavailable' } as const;
        const target = await tx
          .selectFrom('accounts')
          .selectAll()
          .where('id', '=', accountId)
          .forUpdate()
          .executeTakeFirst();
        if (!target) return { type: 'unavailable' } as const;
        if (target.status === AccountStatus.Active) {
          const existing = await tx
            .selectFrom('account_approval_audit')
            .select('approved_at')
            .where('target_account_id', '=', accountId)
            .executeTakeFirst();
          return existing
            ? ({
                type: 'success',
                alreadyApproved: true,
                approvedAt: existing.approved_at,
                users: [],
              } as const)
            : ({ type: 'unavailable' } as const);
        }
        if (
          target.status !== AccountStatus.Unverified ||
          (!target.password &&
            !target.attributes?.googleId &&
            !(await tx
              .selectFrom('account_identities')
              .select('account_id')
              .where('account_id', '=', accountId)
              .limit(1)
              .executeTakeFirst()))
        )
          return { type: 'unavailable' } as const;
        const approvedAt = new Date();
        const account = await tx
          .updateTable('accounts')
          .set({ status: AccountStatus.Active, updated_at: approvedAt })
          .where('id', '=', accountId)
          .where('status', '=', AccountStatus.Unverified)
          .returningAll()
          .executeTakeFirstOrThrow();
        const users = await syncAccountMemberNames(tx, account);
        await tx
          .insertInto('account_approval_audit')
          .values({
            target_account_id: accountId,
            approved_by: actor,
            approved_at: approvedAt,
          })
          .execute();
        return {
          type: 'success',
          alreadyApproved: false,
          approvedAt,
          users,
        } as const;
      });
      if (outcome.type === 'denied') return reply.code(403).send(denied);
      if (outcome.type === 'unavailable')
        return reply.code(409).send(approvalUnavailable);
      if (!outcome.alreadyApproved) {
        eventBus.publish({ type: 'account.updated', accountId });
        publishMemberNameUpdates(accountId, outcome.users);
      }
      return {
        accountId,
        approvedAt: outcome.approvedAt,
        alreadyApproved: outcome.alreadyApproved,
      };
    }
  );
  done();
};
