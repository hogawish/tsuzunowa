import { sql } from 'kysely';

import type { NotionSyncTarget } from '@colanode/core';
import { automaticSyncEnabled } from '@colanode/notion-migration/sync';
import { editableDatabase } from '@colanode/server/api/client/routes/workspaces/notion-enrichment';
import { database, withMigrationLock } from '@colanode/server/data/database';
import {
  plainId,
  notionSnapshotDigest,
  type SourceProperty,
} from '@colanode/server/lib/notion-migration-plan';
import {
  actorContext,
  sourceApi,
  migrationEntries,
  loadRun,
  newRunId,
  type Run,
} from '@colanode/server/lib/notion-migrations';
import { jobService } from '@colanode/server/services/job-service';

export type SyncConfig = {
  fields: Record<string, string>;
  fieldNames: Record<string, string>;
  ignoredFields: string[];
  sourceSchema: string;
  targetSchema: string;
};
export type Checkpoint = {
  dataSourceId: string;
  initial: boolean;
  version: number;
  after?: string;
  queryCursor?: string;
  through: string;
  since?: string;
  dryRun: boolean;
  automatic: boolean;
};
export type SyncSource = {
  id: string;
  object: string;
  parent: { database_id: string };
  properties: Record<string, SourceProperty>;
};
export const loadSyncTarget = (id: string) =>
  database
    .selectFrom('notion_sync_targets')
    .selectAll()
    .where('database_id', '=', id)
    .executeTakeFirstOrThrow();
export type SyncTarget = Awaited<ReturnType<typeof loadSyncTarget>>;
export const syncSourceSchema = (source: SyncSource) =>
  notionSnapshotDigest({ properties: source.properties });
export async function syncSettings(workspaceId: string) {
  const row = await database
    .selectFrom('notion_sync_settings')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .executeTakeFirst();
  return {
    enabled: row?.enabled ?? true,
    intervalSeconds: row?.interval_seconds ?? 300,
  };
}
export async function syncTargetSummary(
  t: SyncTarget
): Promise<NotionSyncTarget> {
  const run = t.active_run_id ? await loadRun(t.active_run_id) : null;
  return {
    databaseId: t.database_id,
    connectionId: t.connection_id,
    sourceDatabaseId: t.source_database_id,
    policy: t.policy,
    baselineComplete: t.baseline_complete,
    activeRunId: run?.id ?? null,
    status: run?.status ?? null,
    dryRun: !!run?.config.dryRun,
    error: run?.error ?? null,
    cursor: t.cursor,
    nextAt: t.next_at.toISOString(),
    managedFields: Object.entries(
      (t.config as unknown as SyncConfig).fieldNames
    ).map(([id, name]) => ({ id, name })),
  };
}
export async function linkSyncTarget(run: Run) {
  if (run.kind !== 'enrich' || run.status !== 'completed' || !run.connection_id)
    throw Error('Completed enrichment required.');
  const workspace = await actorContext(run);
  const target = (await editableDatabase(workspace, run.database_id))!;
  const meta = await migrationEntries(run.id)
    .select('data')
    .where('key', '=', 'metadata')
    .executeTakeFirstOrThrow();
  const api = await sourceApi(run.connection_id, run.workspace_id);
  const dataSourceId = String(run.config.dataSourceId);
  const source = await api.get<SyncSource>('/data_sources/' + dataSourceId);
  if (
    plainId(source.id) !== dataSourceId ||
    source.object !== 'data_source' ||
    plainId(source.parent?.database_id ?? '') !== meta.data.sourceDatabaseId
  )
    throw Error('Source ownership changed.');
  const fields: Record<string, string> = {};
  const typed = meta.data.bindings as Record<string, string>;
  for (const property of Object.values(source.properties)) {
    const id = typed[property.id];
    if (
      id &&
      ['select', 'collaborator'].includes(target.fields[id]?.type ?? '')
    )
      fields[id] = property.id;
    if (property.type === 'title') fields.name = property.id;
    if (
      [
        'rich_text',
        'number',
        'checkbox',
        'select',
        'status',
        'url',
        'email',
        'phone_number',
      ].includes(property.type)
    ) {
      const matches = Object.values(target.fields).filter(
        (f) => f.type === 'text' && f.name === property.name
      );
      if (matches.length === 1) fields[matches[0]!.id] = property.id;
    }
  }
  if (!Object.keys(fields).length) throw Error('No supported fields.');
  for (const key of ['source_id', 'destination_id'] as const) {
    const duplicate = await migrationEntries(run.id)
      .select(key)
      .where('kind', '=', 'binding')
      .where('state', '=', 'confirmed')
      .groupBy(key)
      .having(sql.raw<number>('count(*)'), '>', 1)
      .executeTakeFirst();
    if (duplicate) throw Error('Ambiguous bindings.');
  }
  const count = await migrationEntries(run.id)
    .select(sql.raw<string>('count(*)').as('count'))
    .where('kind', '=', 'binding')
    .where('state', '=', 'confirmed')
    .executeTakeFirstOrThrow();
  if (Number(count.count) === 0) throw Error('No verified bindings.');
  await database.transaction().execute(async (tx) => {
    await tx
      .insertInto('notion_sync_targets')
      .values({
        database_id: run.database_id,
        workspace_id: run.workspace_id,
        connection_id: run.connection_id!,
        actor_id: run.actor_id,
        source_database_id: String(meta.data.sourceDatabaseId),
        data_source_id: dataSourceId,
        parent_id: target.parentId,
        config: JSON.stringify({
          fields,
          fieldNames: Object.fromEntries(
            Object.keys(fields).map((id) => [
              id,
              id === 'name' ? 'Title' : target.fields[id]!.name,
            ])
          ),
          ignoredFields: Object.values(source.properties)
            .filter((p) => !Object.values(fields).includes(p.id))
            .map((p) => p.id),
          sourceSchema: syncSourceSchema(source),
          targetSchema: notionSnapshotDigest({ fields: target.fields }),
        } satisfies SyncConfig),
        policy: 'off',
        version: 1,
        baseline_complete: false,
        cursor: null,
        active_run_id: null,
      })
      .execute();
    await tx
      .insertInto('notion_sync_rows')
      .columns(['database_id', 'source_id', 'destination_id', 'data'])
      .expression(
        migrationEntries(run.id)
          .select([
            sql.val(run.database_id).as('database_id'),
            'source_id',
            'destination_id',
            sql.val(null).as('data'),
          ])
          .where('kind', '=', 'binding')
          .where('state', '=', 'confirmed')
          .where('source_id', 'is not', null)
          .where('destination_id', 'is not', null) as never
      )
      .execute();
  });
}
export const enqueueSync = (runId: string) =>
  jobService.addJob(
    { type: 'notion.sync', runId },
    {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnFail: 20,
    }
  );
export async function requestSync(
  databaseId: string,
  actorId?: string,
  dryRun = false
) {
  const result = await withMigrationLock(databaseId, async () => {
    const t = await loadSyncTarget(databaseId),
      settings = await syncSettings(t.workspace_id);
    if (
      !actorId &&
      (!t.baseline_complete ||
        !automaticSyncEnabled(settings.enabled, [t.policy]))
    )
      return null;
    let previous = t.active_run_id ? await loadRun(t.active_run_id) : null;
    if (previous && ['queued', 'running'].includes(previous.status)) {
      if (dryRun !== !!previous.config.dryRun)
        throw Error(
          'A different sync mode is already active. Wait for it to finish.'
        );
      await enqueueSync(previous.id);
      return previous.id;
    }
    if (previous?.status !== 'paused' || dryRun || previous.config.dryRun)
      previous = null;
    const id = previous?.id ?? newRunId();
    const cp: Checkpoint = previous
      ? (previous.config as unknown as Checkpoint)
      : {
          initial: !t.baseline_complete,
          version: t.version,
          through: new Date().toISOString(),
          dryRun,
          automatic: !actorId,
          dataSourceId: t.data_source_id,
          ...(t.cursor && {
            since: new Date(new Date(t.cursor).getTime() - 60000).toISOString(),
          }),
        };
    cp.version = t.version;
    cp.automatic = !actorId;
    const values = {
      actor_id: actorId ?? t.actor_id,
      status: 'queued',
      phase: cp.initial ? 'baseline' : 'sync',
      config: JSON.stringify(cp),
      error: null,
      updated_at: new Date(),
    };
    await database.transaction().execute(async (tx) => {
      if (previous)
        await tx
          .updateTable('notion_migration_runs')
          .set(values)
          .where('id', '=', id)
          .execute();
      else
        await tx
          .insertInto('notion_migration_runs')
          .values({
            ...values,
            id,
            workspace_id: t.workspace_id,
            database_id: databaseId,
            connection_id: t.connection_id,
            kind: 'sync',
            plan_hash: null,
          })
          .execute();
      await tx
        .updateTable('notion_sync_targets')
        .set({
          active_run_id: id,
          next_at: new Date(Date.now() + settings.intervalSeconds * 1000),
        })
        .where('database_id', '=', databaseId)
        .execute();
    });
    try {
      await enqueueSync(id);
    } catch {
      await database
        .updateTable('notion_migration_runs')
        .set({
          status: 'paused',
          error: 'Queue unavailable. Resume the saved run.',
        })
        .where('id', '=', id)
        .execute();
    }
    return id;
  });
  if (result) return result.result;
  // A worker holding the database lease already owns the active run. Join its
  // identity without trying to acquire that lease or scheduling a second writer.
  const busy = await loadSyncTarget(databaseId);
  const active = busy.active_run_id ? await loadRun(busy.active_run_id) : null;
  if (active && ['queued', 'running'].includes(active.status)) {
    if (dryRun !== !!active.config.dryRun)
      throw Error('A different sync mode is already active.');
    return active.id;
  }
  return null;
}
export async function scanDueSyncTargets() {
  const rows = await database
    .selectFrom('notion_sync_targets as t')
    .leftJoin('notion_sync_settings as s', 's.workspace_id', 't.workspace_id')
    .select('t.database_id')
    .where('t.policy', '!=', 'off')
    .where('t.baseline_complete', '=', true)
    .where('t.next_at', '<=', new Date())
    .where((eb) =>
      eb.or([eb('s.enabled', '=', true), eb('s.enabled', 'is', null)])
    )
    .orderBy('t.next_at')
    .limit(50)
    .execute();
  for (const row of rows) await requestSync(row.database_id);
}
