import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod/v4';

import { ApiErrorCode } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';
import { accountIdSchema } from '@colanode/server/lib/config/administration';

const pageSize = 20;

const cursor = z.strictObject({ after: accountIdSchema.optional() });

export const accountRecoveryInventoryRoutes: FastifyPluginCallbackZod = (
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
      const result = await database
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (tx) => {
          if (!(await canDelegateManagement(tx, request.account.id, null)))
            return null;

        // Inventory case variants using the database's lowercase comparison.
        // Do not strip dots, plus tags, or other address characters.
          const groups = await tx
            .selectFrom('accounts')
            .select([
              sql<string>`lower(email)`.as('email'),
              sql<string>`min(id)`.as('groupId'),
            ])
            .groupBy(sql`lower(email)`)
            .having(sql<number>`count(distinct email)`, '>', 1)
            .$if(!!request.query.after, (query) =>
              query.having(sql<string>`min(id)`, '>', request.query.after!)
            )
            .orderBy('groupId')
            .limit(pageSize + 1)
            .execute();
          const page = groups.slice(0, pageSize);
          if (!page.length) return { items: [], nextCursor: null };

          const accounts = await tx
            .selectFrom('accounts')
            .select([
              'id',
              'email',
              'status',
              sql<string>`lower(email)`.as('normalizedEmail'),
            ])
            .where(
              sql<string>`lower(email)`,
              'in',
              page.map(({ email }) => email)
            )
            .orderBy('id')
            .execute();
          const memberships = await tx
            .selectFrom('users')
            .select(['id', 'account_id', 'workspace_id', 'status', 'role'])
            .where(
              'account_id',
              'in',
              accounts.map(({ id }) => id)
            )
            .orderBy('workspace_id')
            .orderBy('id')
            .execute();

          return {
            items: page.map(({ groupId, email }) => ({
              groupId,
              normalizedEmail: email,
              accounts: accounts
                .filter((account) => account.normalizedEmail === email)
                .map(({ id, email, status }) => ({
                  id,
                  email,
                  status,
                  memberships: memberships
                    .filter((member) => member.account_id === id)
                    .map(({ id, workspace_id, role, status }) => ({
                      id,
                      workspaceId: workspace_id,
                      role,
                      status,
                    })),
                })),
            })),
            nextCursor: groups.length > pageSize ? page.at(-1)!.groupId : null,
          };
        });
      if (!result)
        return reply.code(403).send({
          code: ApiErrorCode.Forbidden,
          message: 'Server operator access is required.',
        });
      return result;
    }
  );
  done();
};
