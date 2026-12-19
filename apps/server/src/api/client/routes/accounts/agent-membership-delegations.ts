import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import { randomUUID } from 'node:crypto';
import { AccountStatus, UserStatus, WorkspaceStatus } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { agentId, activeMember } from '@colanode/server/lib/agent-keys';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';

const denied = {
  message: 'Server operator access or active membership is required.',
};

export const agentMembershipDelegationRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  instance.get('/', async (request, reply) => {
    const result = await database.transaction().execute(async (tx) => {
      if (!(await canDelegateManagement(tx, request.account.id, null)))
        return null;
      return tx
        .selectFrom('agent_membership_delegations as d')
        .innerJoin('accounts as a', 'a.id', 'd.account_id')
        .innerJoin('workspaces as w', 'w.id', 'd.workspace_id')
        .select([
          'd.account_id',
          'd.workspace_id',
          'd.enabled',
          'd.changed_by',
          'd.changed_at',
          'a.name as account_name',
          'w.name as workspace_name',
        ])
        .orderBy('d.changed_at', 'desc')
        .execute();
    });
    return result ?? reply.code(403).send(denied);
  });
  instance.get(
    '/lookup',
    { schema: { querystring: z.object({ email: z.email() }) } },
    async (request, reply) => {
      const result = await database.transaction().execute(async (tx) => {
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return null;
        return tx
          .selectFrom('users as u')
          .innerJoin('accounts as a', 'a.id', 'u.account_id')
          .innerJoin('workspaces as w', 'w.id', 'u.workspace_id')
          .select([
            'a.id as account_id',
            'a.name as account_name',
            'w.id as workspace_id',
            'w.name as workspace_name',
            'u.role',
          ])
          .where('a.email', '=', request.query.email.toLowerCase())
          .where('a.status', '=', AccountStatus.Active)
          .where('u.status', '=', UserStatus.Active)
          .where('u.role', '!=', 'none')
          .where('w.status', '=', WorkspaceStatus.Active)
          .orderBy('w.name')
          .limit(200)
          .execute();
      });
      return result ?? reply.code(403).send(denied);
    }
  );
  instance.put(
    '/',
    {
      schema: {
        body: z.object({
          accountId: agentId,
          workspaceId: agentId,
          enabled: z.boolean(),
        }),
      },
    },
    async (request, reply) => {
      const { accountId, workspaceId, enabled } = request.body;
      const result = await database.transaction().execute(async (tx) => {
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return null;
        // Serialize a grant's enable/disable transitions and key issuance. A new
        // grant ID prevents revoked keys from reviving when access is regranted.
        if (enabled && !(await activeMember(tx, accountId, workspaceId)))
          return null;
        const previous = await tx
          .selectFrom('agent_membership_delegations')
          .selectAll()
          .where('account_id', '=', accountId)
          .where('workspace_id', '=', workspaceId)
          .forUpdate()
          .executeTakeFirst();
        if (previous?.enabled === enabled) return previous;
        if (!previous && !enabled) return null;
        const change = {
          account_id: accountId,
          workspace_id: workspaceId,
          enabled,
          grant_id: randomUUID(),
          changed_by: request.account.id,
          changed_at: new Date(),
        };
        const updated = await tx
          .insertInto('agent_membership_delegations')
          .values(change)
          .onConflict((oc) =>
            oc
              .columns(['account_id', 'workspace_id'])
              .doUpdateSet(change)
              .where('agent_membership_delegations.enabled', '!=', enabled)
          )
          .returningAll()
          .executeTakeFirst();
        return (
          updated ??
          tx
            .selectFrom('agent_membership_delegations')
            .selectAll()
            .where('account_id', '=', accountId)
            .where('workspace_id', '=', workspaceId)
            .executeTakeFirstOrThrow()
        );
      });
      return result ?? reply.code(403).send(denied);
    }
  );
  done();
};
