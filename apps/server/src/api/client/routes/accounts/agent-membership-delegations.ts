import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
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
        .leftJoin('agent_membership_epochs as e', (join) =>
          join
            .onRef('e.account_id', '=', 'd.account_id')
            .onRef('e.workspace_id', '=', 'd.workspace_id')
        )
        .select([
          'd.account_id',
          'd.workspace_id',
          sql<boolean>`d.enabled AND d.membership_version=coalesce(e.version,0)`.as(
            'enabled'
          ),
          'd.private_space_ids',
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
    '/private-spaces/:workspaceId',
    { schema: { params: z.object({ workspaceId: agentId }) } },
    async (request, reply) => {
      const result = await database.transaction().execute(async (tx) => {
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return null;
        const rows = await tx
          .selectFrom('nodes')
          .select(['id', 'attributes'])
          .where('workspace_id', '=', request.params.workspaceId)
          .where('type', '=', 'space')
          .where('parent_id', 'is', null)
          .orderBy('id')
          .execute();
        return rows.flatMap((row) =>
          row.attributes.type === 'space' &&
          row.attributes.visibility !== 'public'
            ? [{ id: row.id, name: row.attributes.name }]
            : []
        );
      });
      return result ?? reply.code(403).send(denied);
    }
  );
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
          privateSpaceIds: z.array(agentId).max(100).optional(),
        }),
      },
    },
    async (request, reply) => {
      const { accountId, workspaceId, enabled, privateSpaceIds } = request.body;
      const result = await database.transaction().execute(async (tx) => {
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return null;
        // Serialize a grant's enable/disable transitions and key issuance. A new
        // grant ID prevents revoked keys from reviving when access is regranted.
        const member = enabled
          ? await activeMember(tx, accountId, workspaceId)
          : null;
        if (enabled && !member) return null;
        const previous = await tx
          .selectFrom('agent_membership_delegations')
          .selectAll()
          .where('account_id', '=', accountId)
          .where('workspace_id', '=', workspaceId)
          .forUpdate()
          .executeTakeFirst();
        if (!previous && !enabled) return null;
        const version =
          member?.membership_version ?? previous?.membership_version ?? 0;
        const ids = enabled
          ? [
              ...new Set(privateSpaceIds ?? previous?.private_space_ids ?? []),
            ].sort()
          : (previous?.private_space_ids ?? []);
        if (enabled && ids.length) {
          const spaces = await tx
            .selectFrom('nodes')
            .select(['id', 'attributes'])
            .where('workspace_id', '=', workspaceId)
            .where('id', 'in', ids)
            .where('type', '=', 'space')
            .where('parent_id', 'is', null)
            .forShare()
            .execute();
          if (
            spaces.length !== ids.length ||
            spaces.some(
              (space) =>
                space.attributes.type !== 'space' ||
                space.attributes.visibility === 'public'
            )
          )
            return null;
        }
        if (
          previous?.enabled === enabled &&
          previous.membership_version === version &&
          JSON.stringify(previous.private_space_ids) === JSON.stringify(ids)
        )
          return previous;
        const change = {
          account_id: accountId,
          workspace_id: workspaceId,
          enabled,
          grant_id: randomUUID(),
          membership_version: version,
          private_space_ids: ids,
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
              .where((eb) =>
                eb.or([
                  eb('agent_membership_delegations.enabled', '!=', enabled),
                  eb(
                    'agent_membership_delegations.membership_version',
                    '!=',
                    version
                  ),
                  eb(
                    'agent_membership_delegations.private_space_ids',
                    '!=',
                    ids
                  ),
                ])
              )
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
