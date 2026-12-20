import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod/v4';

import {
  hasWorkspaceRole,
  migrationId,
  notionSyncSettings,
  notionSyncLink,
  notionSyncPolicy,
  ApiErrorCode,
} from '@colanode/core';
import { editableDatabase } from '@colanode/server/api/client/routes/workspaces/notion-enrichment';
import { database, withMigrationLock } from '@colanode/server/data/database';
import { loadRun } from '@colanode/server/lib/notion-migrations';
import {
  syncSettings,
  syncTargetSummary,
  loadSyncTarget,
  linkSyncTarget,
  requestSync,
} from '@colanode/server/lib/notion-sync-targets';
import { assertSyncGrant } from '@colanode/server/lib/notion-sync-write';

const params = z.object({ workspaceId: migrationId });
const targetParams = params.extend({ databaseId: migrationId });
const unavailable = {
  code: ApiErrorCode.NotFound,
  message: 'Editable sync target unavailable.',
};

export const notionSyncRoutes: FastifyPluginCallbackZod = (app, _, done) => {
  app.get('/settings', { schema: { params } }, async (request) =>
    syncSettings(request.workspace.id)
  );
  app.get(
    '/targets',
    {
      schema: {
        params,
        querystring: z.object({ after: migrationId.optional() }),
      },
    },
    async (request, reply) => {
      if (!hasWorkspaceRole(request.workspace.user.role, 'admin'))
        return reply.code(403).send(unavailable);
      const rows = await database
        .selectFrom('notion_sync_targets')
        .selectAll()
        .where('workspace_id', '=', request.workspace.id)
        .where('database_id', '>', request.query.after ?? '')
        .orderBy('database_id')
        .limit(25)
        .execute();
      return {
        targets: await Promise.all(rows.map(syncTargetSummary)),
        nextCursor: rows.length === 25 ? rows.at(-1)!.database_id : null,
      };
    }
  );
  app.get(
    '/:databaseId/storage',
    { schema: { params: targetParams } },
    async (request, reply) => {
      const t = await loadSyncTarget(request.params.databaseId);
      if (
        t.workspace_id !== request.workspace.id ||
        (!hasWorkspaceRole(request.workspace.user.role, 'admin') &&
          !(await editableDatabase(request.workspace, t.database_id)))
      )
        return reply.code(404).send(unavailable);
      const stat = await database
        .selectFrom('notion_sync_rows')
        .select([
          sql.raw<string>('count(*)').as('rows'),
          sql
            .raw<string>(
              'coalesce(sum(coalesce(pg_column_size(data),0)+octet_length(source_id)+octet_length(destination_id)),0)'
            )
            .as('bytes'),
        ])
        .where('database_id', '=', t.database_id)
        .executeTakeFirstOrThrow();
      return {
        storage: { rows: Number(stat.rows), bytes: Number(stat.bytes) },
      };
    }
  );
  app.put(
    '/settings',
    { schema: { params, body: notionSyncSettings } },
    async (request, reply) => {
      if (!hasWorkspaceRole(request.workspace.user.role, 'admin'))
        return reply.code(403).send(unavailable);
      await database
        .insertInto('notion_sync_settings')
        .values({
          workspace_id: request.workspace.id,
          enabled: request.body.enabled,
          interval_seconds: request.body.intervalSeconds,
        })
        .onConflict((c) =>
          c.column('workspace_id').doUpdateSet({
            enabled: request.body.enabled,
            interval_seconds: request.body.intervalSeconds,
          })
        )
        .execute();
      // A shorter interval must take effect without waiting for the old due date.
      await database
        .updateTable('notion_sync_targets')
        .set({ next_at: new Date() })
        .where('workspace_id', '=', request.workspace.id)
        .execute();
      return syncSettings(request.workspace.id);
    }
  );
  app.post(
    '/link',
    { schema: { params, body: notionSyncLink } },
    async (request, reply) => {
      const run = await loadRun(request.body.runId);
      if (
        !hasWorkspaceRole(request.workspace.user.role, 'admin') ||
        run.workspace_id !== request.workspace.id ||
        !(await editableDatabase(request.workspace, run.database_id))
      )
        return reply.code(404).send(unavailable);
      const locked = await withMigrationLock(run.database_id, async () =>
        linkSyncTarget(
          { ...run, actor_id: request.workspace.user.id },
          request.workspace.user.id
        )
      );
      if (!locked) return reply.code(409).send(unavailable);
      await requestSync(run.database_id, request.workspace.user.id);
      return {
        target: await syncTargetSummary(await loadSyncTarget(run.database_id)),
      };
    }
  );
  const targetRoutes: FastifyPluginCallbackZod = (scoped, _, finish) => {
    scoped.addHook('preHandler', async (request, reply) => {
      const id = (request.params as { databaseId: string }).databaseId;
      if (
        (request.method === 'DELETE' ||
          request.url.split('?')[0]!.endsWith('/revoke')) &&
        hasWorkspaceRole(request.workspace.user.role, 'admin')
      )
        return;
      if (!(await editableDatabase(request.workspace, id)))
        return reply.code(404).send(unavailable);
    });
    scoped.get(
      '/:databaseId',
      { schema: { params: targetParams } },
      async (request) => {
        const target = await database
          .selectFrom('notion_sync_targets')
          .selectAll()
          .where('database_id', '=', request.params.databaseId)
          .where('workspace_id', '=', request.workspace.id)
          .executeTakeFirst();
        return { target: target ? await syncTargetSummary(target) : null };
      }
    );
    scoped.patch(
      '/:databaseId',
      {
        schema: {
          params: targetParams,
          body: z.object({ policy: notionSyncPolicy }),
        },
      },
      async (request, reply) => {
        const t = await loadSyncTarget(request.params.databaseId);
        if (t.workspace_id !== request.workspace.id)
          return reply.code(404).send(unavailable);
        if (!t.baseline_complete && request.body.policy !== 'off')
          return reply.code(409).send({
            code: ApiErrorCode.BadRequest,
            message:
              'Finish the read-only baseline before enabling automatic sync.',
          });
        if (request.body.policy !== 'off') {
          if (t.actor_id !== request.workspace.user.id)
            return reply.code(403).send(unavailable);
          await assertSyncGrant(t);
        }
        await database
          .updateTable('notion_sync_targets')
          .set({
            policy: request.body.policy,
            version: sql.raw('version + 1'),
            next_at: new Date(),
          })
          .where('database_id', '=', t.database_id)
          .where('workspace_id', '=', request.workspace.id)
          .execute();
        return {
          target: await syncTargetSummary(await loadSyncTarget(t.database_id)),
        };
      }
    );
    scoped.post(
      '/:databaseId/revoke',
      {
        schema: {
          params: targetParams,
          body: z.object({ confirm: z.literal(true) }),
        },
      },
      async (request, reply) => {
        if (!hasWorkspaceRole(request.workspace.user.role, 'admin'))
          return reply.code(403).send(unavailable);
        await database
          .updateTable('notion_sync_targets')
          .set({
            grant_revoked: true,
            policy: 'off',
            version: sql.raw('version + 1'),
          })
          .where('database_id', '=', request.params.databaseId)
          .where('workspace_id', '=', request.workspace.id)
          .execute();
        return {
          target: await syncTargetSummary(
            await loadSyncTarget(request.params.databaseId)
          ),
        };
      }
    );
    scoped.post(
      '/:databaseId/run',
      {
        schema: {
          params: targetParams,
          body: z.object({ dryRun: z.boolean().default(false) }),
        },
      },
      async (request, reply) => {
        const t = await loadSyncTarget(request.params.databaseId);
        if (t.workspace_id !== request.workspace.id)
          return reply.code(404).send(unavailable);
        const runId = await requestSync(
          t.database_id,
          request.workspace.user.id,
          request.body.dryRun
        );
        if (!runId)
          return reply.code(409).send({
            code: ApiErrorCode.BadRequest,
            message: 'A migration is busy. Retry after its current operation.',
          });
        return {
          runId,
          target: await syncTargetSummary(await loadSyncTarget(t.database_id)),
        };
      }
    );
    scoped.delete(
      '/:databaseId',
      {
        schema: {
          params: targetParams,
          body: z.object({ confirm: z.literal(true) }),
        },
      },
      async (request, reply) => {
        const t = await loadSyncTarget(request.params.databaseId);
        if (t.workspace_id !== request.workspace.id)
          return reply.code(404).send(unavailable);
        // Delete only correspondence/checkpoints; never destination content.
        // A running worker observes target removal at the next read/write boundary.
        await database
          .updateTable('notion_sync_targets')
          .set({ policy: 'off', version: sql.raw('version + 1') })
          .where('database_id', '=', t.database_id)
          .execute();
        const locked = await withMigrationLock(t.database_id, async () => {
          if (t.active_run_id)
            await database
              .updateTable('notion_migration_runs')
              .set({
                status: 'paused',
                error: 'Sync setup was explicitly removed.',
              })
              .where('id', '=', t.active_run_id)
              .where('status', 'in', ['queued', 'running'])
              .execute();
          await database
            .deleteFrom('notion_sync_targets')
            .where('database_id', '=', t.database_id)
            .execute();
        });
        if (!locked)
          return reply.code(409).send({
            code: ApiErrorCode.BadRequest,
            message:
              'Sync was stopped. Wait for the current operation, then retry removal.',
          });
        return { deleted: true };
      }
    );
    finish();
  };
  app.register(targetRoutes);
  done();
};
