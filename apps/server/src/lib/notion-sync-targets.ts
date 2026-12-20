import { sql } from 'kysely';

import {
  AccountStatus,
  UserStatus,
  type NotionSyncTarget,
} from '@colanode/core';
import { NotionRateError } from '@colanode/notion-migration/notion-api';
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

import {
  assertNotionUnrestricted,
  externalIdentity,
  readConnectionIdentity,
  secretVersion,
} from './notion-read-controls';
import { assertSyncGrant } from './notion-sync-write';

export type SyncConfig = {
  stopReason?: string;
  fields: Record<string, string>;
  fieldNames: Record<string, string>;
  ignoredFields: string[];
  sourceSchema: string;
  targetSchema: string;
};
export type Checkpoint = {
  execution?: number;
  dataSourceId: string;
  initial: boolean;
  version: number;
  after?: string;
  queryCursor?: string;
  through: string;
  since?: string;
  dryRun: boolean;
  automatic: boolean;
  retryAt?: string;
  providerRetries?: number;
  retryExhausted?: boolean;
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
    actorId: t.actor_id,
    approvedBy: t.approved_by,
    approvedAt: t.approved_at.toISOString(),
    grantRevoked: t.grant_revoked,
    policy: t.policy,
    baselineComplete: t.baseline_complete,
    activeRunId: run?.id ?? null,
    status: run?.status ?? null,
    dryRun: !!run?.config.dryRun,
    error: (t.config as SyncConfig).stopReason ?? run?.error ?? null,
    cursor: t.cursor,
    nextAt: t.next_at.toISOString(),
    managedFields: Object.entries(
      (t.config as unknown as SyncConfig).fieldNames
    ).map(([id, name]) => ({ id, name })),
  };
}
export async function linkSyncTarget(run: Run, approvedBy: string) {
  if (run.kind !== 'enrich' || run.status !== 'completed' || !run.connection_id)
    throw Error('Completed enrichment required.');
  const workspace = await actorContext(run);
  const target = (await editableDatabase(workspace, run.database_id))!;
  const connection = await database
    .selectFrom('notion_connections')
    .selectAll()
    .where('id', '=', run.connection_id)
    .where('workspace_id', '=', run.workspace_id)
    .where('enabled', '=', true)
    .executeTakeFirstOrThrow();
  const identity = await readConnectionIdentity(
    connection.id,
    connection.secret
  );
  const provider = identity && externalIdentity(identity);
  if (!identity || !provider) throw Error('sync-source-approval-required');
  await assertNotionUnrestricted(identity);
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
    const approval = await tx
      .selectFrom('users')
      .innerJoin('accounts', 'accounts.id', 'users.account_id')
      .select('users.id')
      .where('users.id', '=', approvedBy)
      .where('users.workspace_id', '=', run.workspace_id)
      .where('users.status', '=', UserStatus.Active)
      .where('accounts.status', '=', AccountStatus.Active)
      .where('users.role', 'in', ['owner', 'admin'])
      .forShare(['users', 'accounts'])
      .executeTakeFirst();
    if (!approval) throw Error('sync-source-approval-required');
    const fresh = await tx
      .selectFrom('notion_connections')
      .selectAll()
      .where('id', '=', connection.id)
      .where('workspace_id', '=', run.workspace_id)
      .where('enabled', '=', true)
      .forShare()
      .executeTakeFirst();
    if (!fresh || fresh.secret !== connection.secret)
      throw Error('connection-unavailable');
    const verified = await tx
      .selectFrom('notion_connection_identities')
      .selectAll()
      .where('connection_id', '=', connection.id)
      .forShare()
      .executeTakeFirst();
    if (
      !verified ||
      verified.secret_version !== secretVersion(fresh.secret) ||
      externalIdentity(verified) !== provider
    )
      throw Error('sync-source-approval-required');
    await assertNotionUnrestricted(verified, tx, true);
    await tx
      .insertInto('notion_sync_settings')
      .values({
        workspace_id: run.workspace_id,
        enabled: true,
        interval_seconds: 300,
      })
      .onConflict((c) => c.column('workspace_id').doNothing())
      .execute();
    await tx
      .insertInto('notion_sync_targets')
      .values({
        database_id: run.database_id,
        workspace_id: run.workspace_id,
        connection_id: run.connection_id!,
        actor_id: run.actor_id,
        approved_by: approvedBy,
        secret_version: secretVersion(connection.secret),
        external_identity: provider,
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
export const enqueueSync = (runId: string, delay = 0) =>
  jobService.addJob(
    { type: 'notion.sync', runId },
    {
      attempts: 3,
      delay,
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
    if (actorId && actorId !== t.actor_id)
      throw Error('sync-source-approval-required');
    await assertSyncGrant(t);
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
      if (
        !previous.config.retryAt ||
        Date.parse(String(previous.config.retryAt)) <= Date.now()
      )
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
    if (actorId && previous?.status === 'paused') cp.providerRetries = 0;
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
          config: JSON.stringify({ ...t.config, stopReason: undefined }),
          next_at: new Date(Date.now() + settings.intervalSeconds * 1000),
        })
        .where('database_id', '=', databaseId)
        .execute();
    });
    try {
      await enqueueSync(
        id,
        Math.max(0, Date.parse(cp.retryAt ?? '') - Date.now()) || 0
      );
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
  if (actorId && actorId !== busy.actor_id)
    throw Error('sync-source-approval-required');
  await assertSyncGrant(busy);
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
    .selectAll('t')
    .where('t.policy', '!=', 'off')
    .where('t.baseline_complete', '=', true)
    .where('t.next_at', '<=', new Date())
    .where((eb) =>
      eb.or([eb('s.enabled', '=', true), eb('s.enabled', 'is', null)])
    )
    .orderBy('t.next_at')
    .limit(50)
    .execute();
  for (const row of rows) {
    try {
      await requestSync(row.database_id);
    } catch (cause) {
      if (
        (cause instanceof NotionRateError && cause.blocked) ||
        (cause instanceof Error &&
          cause.message === 'sync-source-approval-required')
      )
        await stopSyncTarget(
          row,
          'Automatic sync stopped: source approval or provider access requires explicit review.'
        );
    } finally {
      // Failed, busy, or already active targets must rotate out of the first
      // limited page, so a large stopped set cannot starve healthy databases.
      await database
        .updateTable('notion_sync_targets')
        .set({ next_at: new Date(Date.now() + 30000) })
        .where('database_id', '=', row.database_id)
        .where('next_at', '<=', new Date())
        .execute();
    }
  }
}

export async function stopSyncTarget(target: SyncTarget, reason: string) {
  await database.transaction().execute(async (tx) => {
    const current = await tx
      .selectFrom('notion_sync_targets')
      .select(['version', 'active_run_id'])
      .where('database_id', '=', target.database_id)
      .forUpdate()
      .executeTakeFirst();
    if (!current || current.version !== target.version) return;
    await tx
      .updateTable('notion_sync_targets')
      .set({
        policy: 'off',
        version: sql.raw('version + 1'),
        config: JSON.stringify({ ...target.config, stopReason: reason }),
      })
      .where('database_id', '=', target.database_id)
      .where('version', '=', target.version)
      .execute();
    if (current.active_run_id)
      await tx
        .updateTable('notion_migration_runs')
        .set({ status: 'paused', error: reason })
        .where('id', '=', current.active_run_id)
        .where('kind', '=', 'sync')
        .where('status', 'in', ['queued', 'running'])
        .execute();
  });
}
