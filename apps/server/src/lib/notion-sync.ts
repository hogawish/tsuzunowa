import { sql } from 'kysely';

import {
  clearCell,
  UserStatus,
  notionSourceId,
  type FieldValue,
} from '@colanode/core';
import {
  NotionRateError,
  NotionReadError,
} from '@colanode/notion-migration/notion-api';
import {
  planFieldSync,
  automaticSyncEnabled,
  type FieldSyncState,
  type Projection,
} from '@colanode/notion-migration/sync';
import { editableDatabase } from '@colanode/server/api/client/routes/workspaces/notion-enrichment';
import { editableRecord } from '@colanode/server/api/client/routes/workspaces/records';
import { database, withMigrationLock } from '@colanode/server/data/database';
import {
  plainId,
  propertyById,
  comparableValue,
  notionSnapshotDigest,
  sameValue,
  digest,
  type SourceRow,
} from '@colanode/server/lib/notion-migration-plan';
import {
  actorContext,
  sourceApi,
  loadRun,
  saveEntry,
  addDifference,
  peopleValue,
} from '@colanode/server/lib/notion-migrations';
import {
  applySyncRecord,
  assertSyncGrant,
} from '@colanode/server/lib/notion-sync-write';

import {
  loadSyncTarget,
  syncSettings,
  syncSourceSchema,
  type Checkpoint,
  type SyncConfig,
  type SyncSource,
} from './notion-sync-targets';
import {
  claimNotionRun,
  notionWorkerContext,
  mutateNotionState,
  queueNotionContinuation,
  retryBusyNotionWorker,
  enqueueNotionWorker,
} from './notion-worker-context';

// Private comparison fingerprints avoid a second persisted copy of field values.
const fingerprint = (projection: Projection): Projection =>
  Object.fromEntries(
    Object.entries(projection).map(([key, value]) => [
      key,
      notionSnapshotDigest({ value }),
    ])
  );
type RowState = FieldSyncState & {
  editedAt?: string;
  pendingEditedAt?: string;
};

export async function executeNotionSync(runId: string) {
  const initial = await loadRun(runId);
  if (initial.kind !== 'sync') return;
  if (!['queued', 'running'].includes(initial.status)) return;
  const wait = Date.parse(String(initial.config.retryAt ?? '')) - Date.now();
  if (wait > 0) {
    await enqueueNotionWorker(initial, wait);
    return;
  }
  const locked = await withMigrationLock(
    initial.database_id,
    async (assertLease) => {
      const run = await claimNotionRun(runId, assertLease);
      if (!run) return;
      return notionWorkerContext.run(run, async () => {
        const t = await loadSyncTarget(run.database_id),
          cfg = t.config as unknown as SyncConfig,
          cp = run.config as unknown as Checkpoint;
        cp.execution = run.execution;
        const check = async () => {
          await assertLease();
          const current = await loadSyncTarget(t.database_id),
            active = await loadRun(run.id);
          if (
            current.version !== cp.version ||
            current.active_run_id !== run.id ||
            active.status !== 'running' ||
            active.execution !== run.execution
          )
            throw Error('sync-policy-changed');
          if (run.actor_id !== current.actor_id)
            throw Error('sync-source-approval-required');
          await assertSyncGrant(current);
          if (
            cp.automatic &&
            !automaticSyncEnabled(
              (await syncSettings(t.workspace_id)).enabled,
              [current.policy]
            )
          )
            throw Error('sync-policy-changed');
          const workspace = await actorContext(run),
            db = (await editableDatabase(workspace, t.database_id))!;
          if (
            db.parentId !== t.parent_id ||
            notionSnapshotDigest({ fields: db.fields }) !== cfg.targetSchema
          )
            throw Error('sync-destination-schema-changed');
          return { workspace, db };
        };
        try {
          const api = await sourceApi(
            t.connection_id,
            t.workspace_id,
            async () => {
              await check();
            }
          );
          const { db } = await check();
          const source = await api.get<SyncSource>(
            '/data_sources/' + t.data_source_id
          );
          if (
            source.object !== 'data_source' ||
            plainId(source.id) !== t.data_source_id ||
            plainId(source.parent?.database_id ?? '') !==
              t.source_database_id ||
            syncSourceSchema(source) !== cfg.sourceSchema
          )
            throw Error('sync-source-schema-changed');
          // The report describes unresolved differences in this attempt. Successful
          // source/ACL/schema checks resolve prior run-wide interruption notices.
          await mutateNotionState((tx) =>
            tx
              .deleteFrom('notion_migration_entries')
              .where('run_id', '=', run.id)
              .where('kind', '=', 'difference')
              .where('source_id', 'is', null)
              .execute()
          );
          for (const field of cfg.ignoredFields)
            await addDifference(run.id, {
              code: 'sync-field-not-supported',
              source: { id: t.source_database_id },
              setting: field,
            });
          const projectSource = async (row: SourceRow) => {
            if (
              row.object !== 'page' ||
              !notionSourceId.safeParse(row.id).success ||
              plainId(row.parent?.data_source_id ?? '') !== t.data_source_id ||
              !row.properties
            )
              throw Error('sync-source-ownership');
            const values: Projection = {};
            for (const [key, id] of Object.entries(cfg.fields)) {
              const p = propertyById(row.properties, id),
                f = db.fields[key];
              if (!p) continue;
              if (key === 'name' || f?.type === 'text') {
                if (
                  (p.type === 'title' && !Array.isArray(p.title)) ||
                  (p.type === 'rich_text' && !Array.isArray(p.rich_text))
                )
                  continue;
                const parts =
                  p.type === 'title'
                    ? p.title
                    : p.type === 'rich_text'
                      ? p.rich_text
                      : undefined;
                if (
                  parts?.some(
                    (part) =>
                      typeof part.plain_text !== 'string' &&
                      typeof part.text?.content !== 'string'
                  )
                )
                  continue;
                const text = comparableValue(p);
                if (text !== null)
                  values[key] =
                    key === 'name'
                      ? text.trim() || 'Untitled'
                      : { type: 'text', value: text };
              } else if (f?.type === 'collaborator' && p.type === 'people') {
                const value = await peopleValue(run, api, row, id);
                if (value) values[key] = value;
              } else if (
                f?.type === 'select' &&
                ['select', 'status'].includes(p.type)
              ) {
                if (!Object.hasOwn(p, p.type)) continue;
                const option = p.select ?? p.status;
                const matches = Object.values(f.options ?? {}).filter(
                  (x) => x.name === option?.name
                );
                if (!option) values[key] = null;
                else if (matches.length === 1)
                  values[key] = { type: 'string', value: matches[0]!.id };
              }
            }
            return values;
          };
          const processRow = async (row: SourceRow) => {
            const sourceId = plainId(row.id);
            if (cp.initial)
              await mutateNotionState((tx) =>
                tx
                  .deleteFrom('notion_migration_entries')
                  .where('run_id', '=', run.id)
                  .where('kind', '=', 'difference')
                  .where('source_id', '=', sourceId)
                  .execute()
              );
            if (
              !notionSourceId.safeParse(row.id).success ||
              !Number.isFinite(Date.parse(row.last_edited_time))
            )
              throw Error('sync-source-incomplete');
            if (
              !cp.initial &&
              (Date.parse(row.last_edited_time) > Date.parse(cp.through) ||
                (cp.since &&
                  Date.parse(row.last_edited_time) < Date.parse(cp.since)))
            )
              return;
            const binding = await database
              .selectFrom('notion_sync_rows')
              .selectAll()
              .where('database_id', '=', t.database_id)
              .where('source_id', '=', sourceId)
              .executeTakeFirst();
            const note = (code: string, setting?: string) =>
              addDifference(run.id, {
                code,
                setting,
                source: { id: sourceId },
                ...(binding && { destination: { id: binding.destination_id } }),
              });
            if (!binding) {
              await note('sync-new-row-not-supported');
              return;
            }
            if (row.archived || row.in_trash) {
              await note('sync-source-archived');
              return;
            }
            const { workspace } = await check();
            const item = await editableRecord(
              workspace,
              binding.destination_id
            );
            if (
              !item ||
              item.parent.id !== t.database_id ||
              item.record.publicationId
            ) {
              await note('sync-destination-unavailable');
              return;
            }
            const projectTarget = (
              r: Pick<typeof item.record, 'name' | 'fields'>
            ): Projection =>
              Object.fromEntries(
                Object.keys(cfg.fields).map((key) => [
                  key,
                  key === 'name' ? r.name : (r.fields[key] ?? null),
                ])
              );
            const next = await projectSource(row),
              actual = projectTarget(item.record);
            const actualFingerprint = fingerprint(actual);
            await saveEntry(
              run.id,
              'binding/' + sourceId,
              'binding',
              {},
              sourceId,
              binding.destination_id,
              'confirmed'
            );
            const state = binding.data as RowState | null;
            if (
              state &&
              Date.parse(row.last_edited_time) <
                Math.max(
                  Date.parse(state.editedAt ?? '1970-01-01'),
                  Date.parse(state.pendingEditedAt ?? '1970-01-01')
                )
            ) {
              await note('sync-source-older-than-baseline');
              return;
            }
            const checkpoint = async (value: FieldSyncState) =>
              mutateNotionState((tx) =>
                tx
                  .updateTable('notion_sync_rows')
                  .set({
                    data: JSON.stringify({
                      ...value,
                      editedAt: value.pending
                        ? (state?.editedAt ?? row.last_edited_time)
                        : row.last_edited_time,
                      ...(value.pending && {
                        pendingEditedAt: row.last_edited_time,
                      }),
                    }),
                  })
                  .where('database_id', '=', t.database_id)
                  .where('source_id', '=', sourceId)
                  .execute()
              );
            if (cp.initial) {
              if (
                Object.keys(cfg.fields).some((key) => !Object.hasOwn(next, key))
              ) {
                await note('sync-projection-incomplete');
                return;
              }
              if (!cp.dryRun && binding.data === null)
                await checkpoint({
                  source: fingerprint(next),
                  destination: actualFingerprint,
                });
              return; // adoption never changes the destination
            }
            if (binding.data === null) {
              await note('sync-baseline-missing');
              return;
            }
            const plan = planFieldSync(
              binding.data as FieldSyncState,
              fingerprint(next),
              actualFingerprint
            );
            for (const c of plan.conflicts) await note('sync-' + c.code, c.key);
            const keys = Object.keys(plan.next);
            // The baseline stays too, so that the row takes what Notion has by
            // then once it is unlocked.
            if (keys.length && item.record.locked) {
              await note('sync-destination-locked');
              return;
            }
            if (cp.dryRun) {
              if (keys.length)
                await saveEntry(
                  run.id,
                  'operation/' + sourceId,
                  'operation',
                  { action: 'sync-record', fields: keys },
                  sourceId,
                  binding.destination_id,
                  'planned'
                );
              return;
            }
            await checkpoint(plan.checkpoint);
            if (!keys.length) {
              const pending = (binding.data as FieldSyncState).pending;
              if (
                pending &&
                Object.keys(pending.next).every((k) =>
                  sameValue(actualFingerprint[k], pending.next[k])
                )
              )
                await saveEntry(
                  run.id,
                  'operation/' + sourceId,
                  'operation',
                  { action: 'sync-record', fields: Object.keys(pending.next) },
                  sourceId,
                  binding.destination_id,
                  'confirmed'
                );
              return;
            }
            const fresh = await api.get<SourceRow>('/pages/' + sourceId);
            if (
              plainId(fresh.id) !== sourceId ||
              Date.parse(fresh.last_edited_time) !==
                Date.parse(row.last_edited_time) ||
              fresh.archived ||
              fresh.in_trash ||
              !sameValue(await projectSource(fresh), next)
            ) {
              await note('sync-source-changed');
              return;
            }
            for (const key of keys)
              if (db.fields[key]?.type === 'collaborator') {
                const value = next[key] as FieldValue;
                if (value.type !== 'string_array')
                  throw Error('sync-source-incomplete');
                if (value.value.length) {
                  const members = await database
                    .selectFrom('users')
                    .select('id')
                    .where('workspace_id', '=', run.workspace_id)
                    .where('status', '=', UserStatus.Active)
                    .where('role', '!=', 'none')
                    .where('id', 'in', value.value)
                    .execute();
                  if (members.length !== value.value.length)
                    throw Error('sync-member-unavailable');
                }
              }
            await check();
            await saveEntry(
              run.id,
              'operation/' + sourceId,
              'operation',
              { action: 'sync-record', fields: keys },
              sourceId,
              binding.destination_id,
              'intent'
            );
            const outcome = await applySyncRecord(
              t,
              cp,
              run.id,
              binding.destination_id,
              assertLease,
              (current) => {
                if (
                  current.type !== 'record' ||
                  current.publicationId ||
                  current.parentId !== t.database_id ||
                  current.databaseId !== t.database_id
                )
                  return null;
                const now = fingerprint(projectTarget(current));
                if (keys.some((k) => !sameValue(now[k], plan.expected[k])))
                  return null;
                const fields = { ...current.fields };
                for (const key of keys)
                  if (key !== 'name') {
                    const value = next[key];
                    if (value === null) clearCell(fields, key, db.fields[key]);
                    else fields[key] = value as FieldValue;
                  }
                return {
                  ...current,
                  name:
                    keys.includes('name') && typeof next.name === 'string'
                      ? next.name
                      : current.name,
                  fields,
                };
              }
            );
            if (outcome === 'locked') {
              // Nothing was written. A write left pending would hold back what
              // Notion changes until the row is unlocked.
              await mutateNotionState(async (tx) => {
                await tx
                  .updateTable('notion_sync_rows')
                  .set({ data: JSON.stringify(binding.data) })
                  .where('database_id', '=', t.database_id)
                  .where('source_id', '=', sourceId)
                  .execute();
                await tx
                  .deleteFrom('notion_migration_entries')
                  .where('run_id', '=', run.id)
                  .where('key', '=', 'operation/' + sourceId)
                  .execute();
              });
              await note('sync-destination-locked');
              return;
            }
            const verified = await editableRecord(
              (await check()).workspace,
              binding.destination_id
            );
            const verifiedFingerprint = verified
              ? fingerprint(projectTarget(verified.record))
              : {};
            if (
              !verified ||
              verified.parent.id !== t.database_id ||
              keys.some((k) => !sameValue(verifiedFingerprint[k], plan.next[k]))
            ) {
              await note('sync-write-unconfirmed');
              return;
            }
            await checkpoint(plan.confirmed);
            await saveEntry(
              run.id,
              'operation/' + sourceId,
              'operation',
              { action: 'sync-record', fields: keys },
              sourceId,
              binding.destination_id,
              'confirmed'
            );
          };
          const more = async (cursorKey?: string, nextCursor?: string) => {
            await mutateNotionState(async (tx) => {
              if (cursorKey) {
                if (
                  await tx
                    .selectFrom('notion_migration_entries')
                    .select('key')
                    .where('run_id', '=', run.id)
                    .where('key', '=', cursorKey)
                    .executeTakeFirst()
                )
                  throw Error('sync-source-incomplete');
                await tx
                  .insertInto('notion_migration_entries')
                  .values({
                    run_id: run.id,
                    key: cursorKey,
                    kind: 'checkpoint',
                    state: 'confirmed',
                    data: '{}',
                    source_id: null,
                    destination_id: null,
                  })
                  .execute();
              }
              await tx
                .updateTable('notion_migration_runs')
                .set({
                  status: 'queued',
                  config: JSON.stringify(
                    nextCursor ? { ...cp, queryCursor: nextCursor } : cp
                  ),
                  updated_at: new Date(),
                })
                .where('id', '=', run.id)
                .execute();
            });
            if (nextCursor) cp.queryCursor = nextCursor;
            await queueNotionContinuation();
          };
          if (cp.initial) {
            const rows = await database
              .selectFrom('notion_sync_rows')
              .select('source_id')
              .where('database_id', '=', t.database_id)
              .where('source_id', '>', cp.after ?? '')
              .orderBy('source_id')
              .limit(50)
              .execute();
            for (const row of rows) {
              const sourceRow = await api.get<SourceRow>(
                '/pages/' + row.source_id
              );
              if (plainId(sourceRow.id) !== row.source_id)
                throw Error('sync-source-ownership');
              await processRow(sourceRow);
              cp.after = row.source_id;
              await mutateNotionState((tx) =>
                tx
                  .updateTable('notion_migration_runs')
                  .set({ config: JSON.stringify(cp) })
                  .where('id', '=', run.id)
                  .execute()
              );
            }
            if (rows.length === 50) {
              await more();
              return;
            }
          } else {
            const page = await api.get<{
              results: SourceRow[];
              has_more: boolean;
              next_cursor?: string;
              request_status?: { type?: string; incomplete_reason?: string };
            }>('/data_sources/' + t.data_source_id + '/query', {
              query: {
                page_size: 100,
                sorts: [{ timestamp: 'created_time', direction: 'ascending' }],
                filter: {
                  and: [
                    {
                      timestamp: 'last_edited_time',
                      last_edited_time: { on_or_before: cp.through },
                    },
                    ...(cp.since
                      ? [
                          {
                            timestamp: 'last_edited_time',
                            last_edited_time: { on_or_after: cp.since },
                          },
                        ]
                      : []),
                  ],
                },
                ...(cp.queryCursor && { start_cursor: cp.queryCursor }),
              },
            });
            if (
              page.request_status?.type === 'incomplete' ||
              page.request_status?.incomplete_reason ||
              !Array.isArray(page.results) ||
              typeof page.has_more !== 'boolean' ||
              (page.has_more &&
                (!page.next_cursor || page.next_cursor === cp.queryCursor))
            )
              throw Error('sync-source-incomplete');
            for (const row of page.results) await processRow(row);
            if (page.has_more) {
              const cursorKey = 'cursor/' + digest(page.next_cursor);
              await more(cursorKey, page.next_cursor!);
              return;
            }
          }
          await check();
          // Differences do not discard the last source window. A conflicting row
          // must be examined again even if Notion never edits it a second time.
          const conflict = await database
            .selectFrom('notion_migration_entries')
            .select('key')
            .where('run_id', '=', run.id)
            .where('kind', '=', 'difference')
            .where(
              sql.raw<string>("data->>'code'"),
              '!=',
              'sync-field-not-supported'
            )
            .executeTakeFirst();
          const initialBlocked = cp.initial && !!conflict;
          await mutateNotionState(async (tx) => {
            await tx
              .updateTable('notion_migration_runs')
              .set({
                status: initialBlocked ? 'paused' : 'completed',
                phase: initialBlocked ? 'baseline' : 'sync',
                error: initialBlocked
                  ? 'Read-only baseline is incomplete. Review differences and resume after restoring access or source values.'
                  : null,
                config: JSON.stringify(
                  initialBlocked ? { ...cp, after: undefined } : cp
                ),
                updated_at: new Date(),
              })
              .where('id', '=', run.id)
              .execute();
            if (!cp.dryRun)
              await tx
                .updateTable('notion_sync_targets')
                .set({
                  baseline_complete: !cp.initial || !conflict,
                  ...(!conflict && { cursor: cp.through }),
                })
                .where('database_id', '=', t.database_id)
                .where('version', '=', cp.version)
                .execute();
          });
        } catch (cause) {
          try {
            await mutateNotionState(async () => {});
          } catch {
            await retryBusyNotionWorker(run.id);
            return;
          }
          if (cause instanceof NotionRateError && cause.providerResponse)
            cp.providerRetries = (cp.providerRetries ?? 0) + 1;
          if (cause instanceof NotionRateError && !cause.blocked)
            cp.retryAt = new Date(
              Math.max(
                Date.now() +
                  ((cp.providerRetries ?? 0) >= 5
                    ? 300000
                    : cause.providerResponse
                      ? Math.min(
                          30000,
                          2 ** Math.max(0, (cp.providerRetries ?? 1) - 1) * 1000
                        ) + Math.floor(Math.random() * 250)
                      : 1000),
                cause.retryAt
              )
            ).toISOString();
          if (cause instanceof NotionRateError && !cause.blocked) {
            cp.retryExhausted = (cp.providerRetries ?? 0) >= 5;
            await mutateNotionState(async (tx) => {
              await tx
                .updateTable('notion_migration_runs')
                .set({
                  status: 'queued',
                  config: JSON.stringify(cp),
                  error: cp.retryExhausted
                    ? 'Temporary Notion read failures. The saved run will retry after a longer cooldown.'
                    : 'Waiting for the shared Notion read budget.',
                  updated_at: new Date(),
                })
                .where('id', '=', run.id)
                .execute();
              await tx
                .updateTable('notion_sync_targets')
                .set({ next_at: new Date(cp.retryAt!) })
                .where('database_id', '=', t.database_id)
                .execute();
            });
            await queueNotionContinuation(Date.parse(cp.retryAt!) - Date.now());
            return;
          }
          const allowed = new Set([
            'sync-policy-changed',
            'sync-destination-schema-changed',
            'sync-source-schema-changed',
            'sync-source-ownership',
            'sync-source-incomplete',
            'sync-member-unavailable',
            'connection-unavailable',
            'destination-unavailable',
            'sync-source-approval-required',
          ]);
          const code =
            cause instanceof NotionRateError && cause.blocked
              ? 'sync-provider-blocked'
              : cause instanceof Error && allowed.has(cause.message)
                ? cause.message
                : 'sync-interrupted';
          await addDifference(run.id, { code });
          const haltAutomatic =
            (cause instanceof NotionRateError && cause.blocked) ||
            (cause instanceof NotionReadError &&
              [401, 403, 404].includes(cause.status));
          await mutateNotionState(async (tx) => {
            if (haltAutomatic)
              await tx
                .updateTable('notion_sync_targets')
                .set({
                  policy: 'off',
                  version: sql.raw('version + 1'),
                  config: JSON.stringify({
                    ...t.config,
                    stopReason:
                      'Automatic sync stopped after source denial, restriction or exhausted retries. Review access and explicitly resume.',
                  }),
                })
                .where('database_id', '=', t.database_id)
                .execute();
            await tx
              .updateTable('notion_migration_runs')
              .set({
                status: 'paused',
                config: JSON.stringify(cp),
                error:
                  cause instanceof NotionRateError && cause.blocked
                    ? 'Notion restricted this connection. A Workspace administrator must explicitly revalidate access; enabling or resuming alone cannot bypass the restriction.'
                    : 'Sync paused. Check source access, destination permission, schema and differences before resuming.',
                updated_at: new Date(),
              })
              .where('id', '=', run.id)
              .execute();
          });
        }
      });
    }
  );
  if (!locked) await retryBusyNotionWorker(runId);
}
