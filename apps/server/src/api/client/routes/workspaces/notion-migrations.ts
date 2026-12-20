import { Readable } from 'node:stream';

import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  hasWorkspaceRole,
  migrationId,
  notionConnectionInput,
  notionPreviewInput,
  zipMigrationEntry,
  type MigrationRun,
} from '@colanode/core';
import { database, withMigrationLock } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import {
  encryptNotionToken,
  decryptNotionToken,
  digest,
} from '@colanode/server/lib/notion-migration-plan';
import {
  migrationRuns,
  migrationEntries,
  loadRun,
  newRunId,
  saveEntry,
  sourceApi,
} from '@colanode/server/lib/notion-migrations';
import {
  probeNotionIdentity,
  readConnectionIdentity,
  revalidateNotionIdentity,
  secretVersion,
  notionReadStatus,
  credentialKey,
} from '@colanode/server/lib/notion-read-controls';
import { jobService } from '@colanode/server/services/job-service';

import { editableDatabase } from './notion-enrichment';
import { notionSyncRoutes } from './notion-sync';
import { editableRecord } from './records';

const params = z.object({ workspaceId: migrationId });
const runParams = params.extend({ runId: migrationId });
const connectionParams = params.extend({ connectionId: migrationId });
const error = (message: string) => ({ code: ApiErrorCode.BadRequest, message });
const sourceInput = z.object({
  databaseId: migrationId,
  connectionId: migrationId,
  source: z.string().min(1).max(2000),
});
const enqueue = (runId: string, delay = 0) =>
  jobService.addJob(
    { type: 'notion.migration', runId },
    {
      attempts: 3,
      delay,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnFail: 20,
    }
  );

async function summary(
  run: Awaited<ReturnType<typeof loadRun>>
): Promise<MigrationRun> {
  const metadata = await migrationEntries(run.id)
    .select('data')
    .where('key', '=', 'metadata')
    .executeTakeFirst();
  const stats = await migrationEntries(run.id)
    .select([
      sql<string>`count(*)`.as('entries'),
      sql<string>`coalesce(sum(pg_column_size(data) + octet_length(key)), 0)`.as(
        'bytes'
      ),
    ])
    .executeTakeFirstOrThrow();
  return {
    connectionId: run.connection_id,
    sourceDatabaseId:
      typeof metadata?.data.sourceDatabaseId === 'string'
        ? metadata.data.sourceDatabaseId
        : null,
    id: run.id,
    databaseId: run.database_id,
    kind: run.kind,
    phase: run.phase,
    status: run.status,
    planHash: run.plan_hash,
    createdAt: run.created_at.toISOString(),
    updatedAt: run.updated_at.toISOString(),
    bytes: Number(stats.bytes),
    entries: Number(stats.entries),
    error: run.error,
  };
}

export const notionMigrationRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  // Never pass errors containing upstream responses or credentials to the general logger.
  instance.setErrorHandler((_cause, _request, reply) =>
    reply
      .code(400)
      .send(
        error(
          'Migration request could not be completed. Check access, input and server configuration.'
        )
      )
  );
  instance.register(notionSyncRoutes, { prefix: '/sync' });

  instance.get('/connections', { schema: { params } }, async (request) => ({
    connections: await Promise.all(
      (
        await database
          .selectFrom('notion_connections')
          .select(['id', 'name', 'enabled', 'updated_at', 'secret'])
          .where('workspace_id', '=', request.workspace.id)
          .orderBy('name')
          .execute()
      ).map(async (row) => {
        const identity = await readConnectionIdentity(row.id, row.secret);
        const key = config.notionMigration.encryptionKey;
        let credential = identity?.credential_key ?? undefined;
        let credentialsUnavailable = !key;
        if (!credential && key) {
          try {
            credential = credentialKey(
              decryptNotionToken(row.secret, key, request.workspace.id)
            );
          } catch {
            credentialsUnavailable = true;
          }
        }
        const status = await notionReadStatus(row.id, row.secret, credential);
        return {
          id: row.id,
          name: row.name,
          enabled: row.enabled,
          updatedAt: row.updated_at.toISOString(),
          ...status,
          identityVerified: !credentialsUnavailable && status.identityVerified,
          credentialsUnavailable,
        };
      })
    ),
    configured: !!config.notionMigration.encryptionKey,
  }));
  instance.post(
    '/connections',
    { schema: { params, body: notionConnectionInput } },
    async (request, reply) => {
      if (!hasWorkspaceRole(request.workspace.user.role, 'admin'))
        return reply.code(403).send(error('Workspace administrator required.'));
      const key = config.notionMigration.encryptionKey;
      if (!key)
        return reply
          .code(503)
          .send(
            error(
              'Configure notionMigration.encryptionKey on the server before registering a connection.'
            )
          );
      const identity = await probeNotionIdentity(request.body.token);
      const id = newRunId();
      const secret = encryptNotionToken(
        request.body.token,
        key,
        request.workspace.id
      );
      await database.transaction().execute(async (tx) => {
        await tx
          .insertInto('notion_connections')
          .values({
            id,
            workspace_id: request.workspace.id,
            name: request.body.name,
            secret,
            enabled: true,
          })
          .execute();
        await tx
          .insertInto('notion_connection_identities')
          .values({
            connection_id: id,
            secret_version: secretVersion(secret),
            ...identity,
          })
          .execute();
      });
      return { id };
    }
  );
  instance.patch(
    '/connections/:connectionId',
    {
      schema: {
        params: connectionParams,
        body: z.object({
          enabled: z.boolean().optional(),
          name: z.string().trim().min(1).max(100).optional(),
          token: z.string().trim().min(1).max(1000).optional(),
        }),
      },
    },
    async (request, reply) => {
      if (!hasWorkspaceRole(request.workspace.user.role, 'admin'))
        return reply.code(403).send(error('Workspace administrator required.'));
      const { token, ...values } = request.body;
      const owned = await database
        .selectFrom('notion_connections')
        .select(['id', 'secret'])
        .where('id', '=', request.params.connectionId)
        .where('workspace_id', '=', request.workspace.id)
        .executeTakeFirst();
      if (!owned) return reply.code(404).send(error('Connection unavailable.'));
      let secret: string | undefined;
      let identity: Awaited<ReturnType<typeof probeNotionIdentity>> | undefined;
      if (token) {
        identity = await probeNotionIdentity(token);
        secret = encryptNotionToken(
          token,
          config.notionMigration.encryptionKey ?? '',
          request.workspace.id
        );
      }
      await database.transaction().execute(async (tx) => {
        const current = await tx
          .selectFrom('notion_connections')
          .select(['id', 'secret'])
          .where('id', '=', owned.id)
          .where('workspace_id', '=', request.workspace.id)
          .forUpdate()
          .executeTakeFirst();
        if (!current || current.secret !== owned.secret)
          throw Error('connection-unavailable');
        const updated = await tx
          .updateTable('notion_connections')
          .set({ ...values, ...(secret && { secret }), updated_at: new Date() })
          .where('id', '=', request.params.connectionId)
          .where('workspace_id', '=', request.workspace.id)
          .returning('id')
          .executeTakeFirst();
        if (!updated) throw Error('connection-unavailable');
        if (secret && identity)
          await tx
            .insertInto('notion_connection_identities')
            .values({
              connection_id: request.params.connectionId,
              secret_version: secretVersion(secret),
              ...identity,
            })
            .onConflict((c) =>
              c.column('connection_id').doUpdateSet({
                secret_version: secretVersion(secret!),
                ...identity,
              })
            )
            .execute();
      });
      return { updated: true };
    }
  );
  instance.post(
    '/connections/:connectionId/revalidate',
    { schema: { params: connectionParams } },
    async (request, reply) => {
      if (!hasWorkspaceRole(request.workspace.user.role, 'admin'))
        return reply.code(403).send(error('Workspace administrator required.'));
      const row = await database
        .selectFrom('notion_connections')
        .selectAll()
        .where('id', '=', request.params.connectionId)
        .where('workspace_id', '=', request.workspace.id)
        .executeTakeFirstOrThrow();
      const token = decryptNotionToken(
        row.secret,
        config.notionMigration.encryptionKey ?? '',
        row.workspace_id
      );
      const old = await readConnectionIdentity(row.id, row.secret);
      await revalidateNotionIdentity(token, old, async (tx, identity) => {
        const current = await tx
          .selectFrom('notion_connections')
          .select('secret')
          .where('id', '=', row.id)
          .where('workspace_id', '=', request.workspace.id)
          .forUpdate()
          .executeTakeFirst();
        if (!current || current.secret !== row.secret)
          throw Error('connection-unavailable');
        await tx
          .insertInto('notion_connection_identities')
          .values({
            connection_id: row.id,
            secret_version: secretVersion(row.secret),
            ...identity,
          })
          .onConflict((c) =>
            c.column('connection_id').doUpdateSet({
              secret_version: secretVersion(row.secret),
              ...identity,
            })
          )
          .execute();
      });
      return { updated: true };
    }
  );
  instance.delete(
    '/connections/:connectionId',
    {
      schema: {
        params: connectionParams,
        body: z.object({ confirm: z.literal(true) }),
      },
    },
    async (request, reply) => {
      if (!hasWorkspaceRole(request.workspace.user.role, 'admin'))
        return reply.code(403).send(error('Workspace administrator required.'));
      await database
        .deleteFrom('notion_connections')
        .where('id', '=', request.params.connectionId)
        .where('workspace_id', '=', request.workspace.id)
        .execute();
      return { deleted: true };
    }
  );

  instance.post(
    '/preview',
    { schema: { params, body: notionPreviewInput } },
    async (request, reply) => {
      const db = await editableDatabase(
        request.workspace,
        request.body.databaseId
      );
      if (!db)
        return reply.code(404).send(error('Editable database unavailable.'));
      const connection = await database
        .selectFrom('notion_connections')
        .select('id')
        .where('id', '=', request.body.connectionId)
        .where('workspace_id', '=', request.workspace.id)
        .where('enabled', '=', true)
        .executeTakeFirst();
      if (!connection)
        return reply.code(404).send(error('Connection unavailable.'));
      const id = newRunId();
      await database
        .insertInto('notion_migration_runs')
        .values({
          id,
          workspace_id: request.workspace.id,
          database_id: db.id,
          connection_id: connection.id,
          actor_id: request.workspace.user.id,
          kind: 'enrich',
          phase: 'capture',
          status: 'queued',
          config: JSON.stringify(request.body),
          plan_hash: null,
          error: null,
        })
        .execute();
      try {
        await enqueue(id);
      } catch {
        await database
          .updateTable('notion_migration_runs')
          .set({
            status: 'paused',
            error:
              'Background queue unavailable. Restore it and resume this run.',
          })
          .where('id', '=', id)
          .execute();
      }
      return { run: await summary(await loadRun(id)) };
    }
  );

  instance.post(
    '/source',
    { schema: { params, body: sourceInput } },
    async (request, reply) => {
      if (!(await editableDatabase(request.workspace, request.body.databaseId)))
        return reply.code(404).send(error('Editable database unavailable.'));
      const match = request.body.source.match(
        /([a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:[?#/]|$)/i
      );
      if (!match)
        return reply
          .code(400)
          .send(error('Enter a Notion database URL or data source ID.'));
      const id = match[1]!.replaceAll('-', '').toLowerCase();
      const api = await sourceApi(
        request.body.connectionId,
        request.workspace.id
      );
      let selected = id;
      let sources: { id: string; name: string }[] = [];
      try {
        const db = await api.get<{
          object: string;
          data_sources: { id: string; name: string }[];
        }>('/databases/' + id);
        if (db.object === 'database' && db.data_sources?.length) {
          sources = db.data_sources;
          selected = sources[0]!.id.replaceAll('-', '').toLowerCase();
        }
      } catch (cause) {
        if ((cause as { status?: number }).status !== 404) throw cause;
      }
      const source = await api.get<{
        properties: Record<string, { id: string; name: string; type: string }>;
      }>('/data_sources/' + selected);
      return {
        dataSourceId: selected,
        sources,
        properties: Object.values(source.properties).map(
          ({ id, name, type }) => ({ id, name, type })
        ),
      };
    }
  );
  instance.get(
    '/runs',
    {
      schema: {
        params,
        querystring: z.object({
          databaseId: migrationId.optional(),
          after: migrationId.optional(),
          completedEnrich: z.literal('true').optional(),
        }),
      },
    },
    async (request, reply) => {
      const databaseId = request.query.databaseId;
      if (
        databaseId
          ? !(await editableDatabase(request.workspace, databaseId))
          : !hasWorkspaceRole(request.workspace.user.role, 'admin')
      )
        return reply
          .code(404)
          .send(
            error('Editable database or migration management access required.')
          );
      let query = migrationRuns()
        .selectAll()
        .where('workspace_id', '=', request.workspace.id);
      if (databaseId) query = query.where('database_id', '=', databaseId);
      if (databaseId) query = query.where('kind', '!=', 'sync');
      const completedEnrich = request.query.completedEnrich === 'true';
      if (completedEnrich)
        query = query
          .where('kind', '=', 'enrich')
          .where('status', '=', 'completed');
      const rows = await query
        .where(
          'id',
          completedEnrich ? '<' : '>',
          request.query.after ?? (completedEnrich ? 'z'.repeat(28) : '')
        )
        .orderBy('id', completedEnrich ? 'desc' : 'asc')
        .limit(50)
        .execute();
      return {
        runs: await Promise.all(rows.map(summary)),
        nextCursor: rows.length === 50 ? rows.at(-1)!.id : null,
      };
    }
  );

  const runRoutes: FastifyPluginCallbackZod = (scoped, _, finish) => {
    scoped.addHook('preHandler', async (request, reply) => {
      const run = await migrationRuns()
        .selectAll()
        .where('id', '=', (request.params as { runId: string }).runId)
        .where('workspace_id', '=', request.workspace.id)
        .executeTakeFirst();
      if (
        !run ||
        (!(await editableDatabase(request.workspace, run.database_id)) &&
          !hasWorkspaceRole(request.workspace.user.role, 'admin'))
      )
        return reply.code(404).send(error('Editable migration unavailable.'));
    });
    scoped.get(
      '/:runId',
      {
        schema: {
          params: runParams,
          querystring: z.object({
            after: z.string().max(2000).optional(),
            kind: z
              .enum(['operation', 'binding', 'difference', 'zip-binding'])
              .default('difference'),
          }),
        },
      },
      async (request) => {
        const entries = await migrationEntries(request.params.runId)
          .selectAll()
          .where('kind', '=', request.query.kind)
          .where('key', '>', request.query.after ?? '')
          .orderBy('key')
          .limit(100)
          .execute();
        const counts = await migrationEntries(request.params.runId)
          .select(['kind', 'state', sql<string>`count(*)`.as('count')])
          .groupBy(['kind', 'state'])
          .execute();
        return {
          run: await summary(await loadRun(request.params.runId)),
          counts,
          entries: entries.map((entry) => ({
            key: entry.key,
            kind: entry.kind,
            state: entry.state,
            sourceId: entry.source_id,
            destinationId: entry.destination_id,
            data: entry.data,
          })),
          nextCursor: entries.length === 100 ? entries.at(-1)!.key : null,
        };
      }
    );
    scoped.post(
      '/:runId/apply',
      {
        schema: {
          params: runParams,
          body: z.object({ planHash: z.string().length(64) }),
        },
      },
      async (request, reply) => {
        const run = await loadRun(request.params.runId);
        if (!(await editableDatabase(request.workspace, run.database_id)))
          return reply.code(404).send(error('Editable database unavailable.'));
        if (
          run.kind !== 'enrich' ||
          !run.plan_hash ||
          run.plan_hash !== request.body.planHash ||
          !['ready', 'paused', 'completed'].includes(run.status)
        )
          return reply.code(409).send(error('Preview or run state changed.'));
        const queued = await database
          .updateTable('notion_migration_runs')
          .set({
            actor_id: request.workspace.user.id,
            status: 'queued',
            phase: 'apply',
            config: JSON.stringify({ ...run.config, providerRetries: 0 }),
            updated_at: new Date(),
          })
          .where('id', '=', run.id)
          .where('status', '=', run.status)
          .returning('id')
          .executeTakeFirst();
        if (!queued)
          return reply.code(409).send(error('Run is already active.'));
        try {
          await enqueue(
            run.id,
            Math.max(
              0,
              Date.parse(String(run.config.retryAt ?? '')) - Date.now()
            ) || 0
          );
        } catch {
          await database
            .updateTable('notion_migration_runs')
            .set({
              status: 'paused',
              error:
                'Background queue unavailable. Restore it and resume this run.',
            })
            .where('id', '=', run.id)
            .execute();
        }
        return { run: await summary(await loadRun(run.id)) };
      }
    );
    scoped.post(
      '/:runId/pause',
      { schema: { params: runParams } },
      async (request) => {
        await database
          .updateTable('notion_migration_runs')
          .set({ status: 'paused', updated_at: new Date() })
          .where('id', '=', request.params.runId)
          .where('status', 'in', ['queued', 'running'])
          .execute();
        return { run: await summary(await loadRun(request.params.runId)) };
      }
    );
    scoped.post(
      '/:runId/resume',
      { schema: { params: runParams } },
      async (request, reply) => {
        const run = await loadRun(request.params.runId);
        if (!(await editableDatabase(request.workspace, run.database_id)))
          return reply.code(404).send(error('Editable database unavailable.'));
        if (run.phase !== 'capture' || run.status !== 'paused')
          return reply
            .code(409)
            .send(error('Use the reviewed plan hash to resume applying.'));
        await database
          .updateTable('notion_migration_runs')
          .set({
            actor_id: request.workspace.user.id,
            status: 'queued',
            config: JSON.stringify({ ...run.config, providerRetries: 0 }),
            updated_at: new Date(),
          })
          .where('id', '=', run.id)
          .where('status', '=', 'paused')
          .execute();
        try {
          await enqueue(
            run.id,
            Math.max(
              0,
              Date.parse(String(run.config.retryAt ?? '')) - Date.now()
            ) || 0
          );
        } catch {
          await database
            .updateTable('notion_migration_runs')
            .set({
              status: 'paused',
              error:
                'Background queue unavailable. Restore it and resume this run.',
            })
            .where('id', '=', run.id)
            .execute();
        }
        return { run: await summary(await loadRun(run.id)) };
      }
    );
    scoped.delete(
      '/:runId',
      {
        schema: {
          params: runParams,
          body: z.object({ confirm: z.literal(true) }),
        },
      },
      async (request, reply) => {
        const run = await loadRun(request.params.runId);
        if (['queued', 'running'].includes(run.status))
          return reply
            .code(409)
            .send(error('Pause the run before deleting its resume records.'));
        const locked = await withMigrationLock(run.database_id, async () => {
          await database.transaction().execute(async (trx) => {
            await trx
              .updateTable('notion_sync_targets')
              .set({ active_run_id: null })
              .where('active_run_id', '=', run.id)
              .execute();
            await trx
              .insertInto('notion_migration_tombstones')
              .values({ id: run.id, workspace_id: run.workspace_id })
              .onConflict((conflict) => conflict.column('id').doNothing())
              .execute();
            await trx
              .deleteFrom('notion_migration_runs')
              .where('id', '=', run.id)
              .execute();
          });
        });
        if (!locked)
          return reply
            .code(409)
            .send(
              error('The run is finishing an operation. Retry after it stops.')
            );
        return { deleted: true };
      }
    );
    scoped.get(
      '/:runId/report',
      { schema: { params: runParams } },
      async (request, reply) => {
        const run = await loadRun(request.params.runId);
        const differences = await migrationEntries(run.id)
          .select([
            sql<string>`data->>'code'`.as('code'),
            sql<string>`count(*)`.as('count'),
          ])
          .where('kind', '=', 'difference')
          .groupBy(sql`data->>'code'`)
          .execute();
        const records = await migrationEntries(run.id)
          .select(sql<string>`count(*)`.as('count'))
          .where((eb) =>
            eb.or([
              eb('kind', '=', 'binding'),
              eb.and([
                eb('kind', '=', 'zip-binding'),
                sql<boolean>`data->>'kind' = 'record'`,
              ]),
            ])
          )
          .executeTakeFirstOrThrow();
        const metadata = await migrationEntries(run.id)
          .select('data')
          .where('key', '=', 'metadata')
          .executeTakeFirst();
        const report = {
          schemaVersion: 1,
          mode: run.kind === 'sync' ? 'api' : 'zip',
          runner: 'browser',
          phase:
            run.kind === 'sync'
              ? 'sync'
              : run.kind === 'zip'
                ? 'plan'
                : 'enrich',
          status:
            run.status === 'completed'
              ? run.kind === 'sync' && run.config.dryRun
                ? 'planned'
                : 'verified'
              : run.status === 'ready' || run.status === 'recorded'
                ? 'planned'
                : 'incomplete',
          source: {
            id: metadata?.data.sourceDatabaseId ?? run.config.dataSourceId,
          },
          destination: {
            workspaceId: run.workspace_id,
            parentId: metadata?.data.parentId ?? run.database_id,
          },
          counts: { pages: 0, databases: 1, records: Number(records.count) },
          differenceCounts: Object.fromEntries(
            differences.map((row) => [row.code, Number(row.count)])
          ),
          runId: run.id,
          ...(run.kind === 'sync' && {
            sync: {
              dryRun: run.config.dryRun,
              baselineOnly: run.config.initial,
              automatic: run.config.automatic,
              since: run.config.since,
              through: run.config.through,
            },
          }),
        };
        async function* output() {
          yield JSON.stringify(report).slice(0, -1) + ',"differences":[';
          let after = '',
            first = true;
          while (true) {
            const rows = await migrationEntries(run.id)
              .select(['key', 'data'])
              .where('kind', '=', 'difference')
              .where('key', '>', after)
              .orderBy('key')
              .limit(100)
              .execute();
            if (!rows.length) break;
            for (const row of rows) {
              yield (first ? '' : ',') + JSON.stringify(row.data);
              first = false;
            }
            after = rows.at(-1)!.key;
          }
          yield ']}';
        }
        return reply
          .type('application/json')
          .header(
            'Content-Disposition',
            `attachment; filename="migration-report.${run.kind === 'sync' ? 'sync' : run.kind === 'zip' ? 'plan' : 'enrich'}.json"`
          )
          .send(Readable.from(output()));
      }
    );
    finish();
  };
  instance.register(runRoutes, { prefix: '/runs' });

  instance.post(
    '/zip-records',
    {
      schema: {
        params,
        body: z.object({
          databaseId: migrationId,
          runId: migrationId.optional(),
          entries: z.array(zipMigrationEntry).max(100),
          complete: z.boolean().default(false),
        }),
      },
    },
    async (request, reply) => {
      if (!(await editableDatabase(request.workspace, request.body.databaseId)))
        return reply
          .code(404)
          .send(
            error(
              'Database has not synced to the server or is not editable. Retry saving the log after sync.'
            )
          );
      const locked = await withMigrationLock(
        request.body.databaseId,
        async () => {
          const id = request.body.runId ?? newRunId();
          if (
            await database
              .selectFrom('notion_migration_tombstones')
              .select('id')
              .where('id', '=', id)
              .executeTakeFirst()
          )
            return reply
              .code(410)
              .send(error('This migration record was explicitly deleted.'));
          const existing = await migrationRuns()
            .selectAll()
            .where('id', '=', id)
            .executeTakeFirst();
          if (
            existing &&
            (existing.workspace_id !== request.workspace.id ||
              existing.database_id !== request.body.databaseId ||
              existing.kind !== 'zip')
          )
            return reply.code(409).send(error('Run binding differs.'));
          if (!existing)
            await database
              .insertInto('notion_migration_runs')
              .values({
                id,
                workspace_id: request.workspace.id,
                database_id: request.body.databaseId,
                connection_id: null,
                actor_id: request.workspace.user.id,
                kind: 'zip',
                status: 'recorded',
                phase: 'plan',
                config: '{}',
                plan_hash: null,
                error: null,
              })
              .execute();
          for (const entry of request.body.entries) {
            const entryKey = 'zip/' + digest(entry.key);
            const previous = await migrationEntries(id)
              .selectAll()
              .where('key', '=', entryKey)
              .executeTakeFirst();
            if (
              previous &&
              (previous.source_id !== entry.sourceId ||
                previous.destination_id !== entry.destinationId)
            )
              return reply.code(409).send(error('Saved ZIP binding differs.'));
            if (
              entry.kind === 'database' &&
              entry.destinationId !== request.body.databaseId
            )
              return reply.code(400).send(error('Database binding differs.'));
            if (
              entry.kind === 'record' &&
              (await editableRecord(request.workspace, entry.destinationId))
                ?.parent.id !== request.body.databaseId
            )
              return reply
                .code(400)
                .send(error('Record binding differs or has not synced.'));
            await saveEntry(
              id,
              entryKey,
              'zip-binding',
              { sourcePath: entry.sourcePath, kind: entry.kind },
              entry.sourceId,
              entry.destinationId,
              'confirmed'
            );
          }
          return { id, run: await summary(await loadRun(id)) };
        }
      );
      if (!locked)
        return reply
          .code(409)
          .send(
            error(
              'Migration record is busy. Retry after the current operation.'
            )
          );
      return locked.result;
    }
  );
  done();
};
