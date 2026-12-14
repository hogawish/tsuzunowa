import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod/v4';

import {
  getBodyReadScope,
  withBodyRead,
} from '@colanode/server/lib/body-reads';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';

export const cachedNodeAccessRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.post(
    '/cached-node-access',
    {
      schema: {
        body: z.object({
          nodeIds: z.array(z.string().min(1).max(64)).min(1).max(100),
        }),
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const workspace = request.workspace;
      const { id: workspaceId, user } = workspace;
      const nodes = await withBodyRead(async (trx) => {
        const scope = await getBodyReadScope(trx, workspace);
        if (!scope?.rootIds.length) return [];

        // Cached full-sync rows require live access to their actual root.
        // A Page share may allow a sanitized server view of the same ID.
        return trx
          .selectFrom('nodes as n')
          .select('n.id')
          .where('n.workspace_id', '=', workspaceId)
          .where('n.id', 'in', request.body.nodeIds)
          .where(chatPolicyAllowsNode(sql.ref('n.id'), workspaceId))
          .where(
            sql<boolean>`exists (
            with recursive ancestors(id, parent_id, depth) as (
              select n.id, n.parent_id, 1
              union all
              select parent.id, parent.parent_id, child.depth + 1
              from ancestors child join nodes parent on parent.id = child.parent_id
              where parent.workspace_id = ${workspaceId} and child.depth < 128
            )
            select 1 from ancestors
            where parent_id is null and id = any(${scope.rootIds}::varchar[])
          )`
          )
          .execute();
      });
      return {
        accountId: user.accountId,
        userId: user.id,
        workspaceId,
        nodeIds: nodes.map(({ id }) => id),
      };
    }
  );
  done();
};
