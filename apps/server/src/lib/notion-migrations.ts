import { createHash } from 'node:crypto';

import { sql } from 'kysely';

import {
  generateId,
  generateFractionalIndex,
  IdType,
  UserStatus,
  AccountStatus,
  WorkspaceStatus,
  notionSourceId,
  type FieldAttributes,
  type FieldValue,
  type DatabaseViewAttributes,
  type NotionPreviewInput,
  type MigrationDifference,
} from '@colanode/core';
import {
  stableId,
  convertExistingView,
} from '@colanode/notion-migration/database';
import {
  NotionRateError,
  type NotionApi,
} from '@colanode/notion-migration/notion-api';
import { editableDatabase } from '@colanode/server/api/client/routes/workspaces/notion-enrichment';
import { editableRecord } from '@colanode/server/api/client/routes/workspaces/records';
import { database, withMigrationLock } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { getUserSpaceGroupRoles } from '@colanode/server/lib/groups';
import {
  fetchNode,
  fetchNodeTree,
  mapNode,
  updateNode,
  createNode,
} from '@colanode/server/lib/nodes';
import {
  controlledNotionApi,
  readConnectionIdentity,
} from '@colanode/server/lib/notion-read-controls';
import type { WorkspaceContext } from '@colanode/server/types/api';

import {
  decryptNotionToken,
  digest,
  notionSnapshotDigest,
  plainId,
  propertyById,
  comparableValue,
  matchKey,
  destinationMatchKey,
  sameValue,
  emptyValue,
  type SourceProperty,
  type SourceRow,
} from './notion-migration-plan';
import {
  mutateNotionState,
  notionWorkerContext,
  claimNotionRun,
  queueNotionContinuation,
  retryBusyNotionWorker,
  enqueueNotionWorker,
} from './notion-worker-context';

export const migrationRuns = () => database.selectFrom('notion_migration_runs');
export const migrationEntries = (runId: string) =>
  database.selectFrom('notion_migration_entries').where('run_id', '=', runId);
export type Run = Awaited<ReturnType<typeof loadRun>> & {
  assertLease?: () => Promise<void>;
};
export const loadRun = (id: string) =>
  migrationRuns().selectAll().where('id', '=', id).executeTakeFirstOrThrow();

export async function saveEntry(
  runId: string,
  key: string,
  kind: string,
  data: object,
  sourceId: string | null = null,
  destinationId: string | null = null,
  state = 'pending'
) {
  const insert = (db: typeof database) =>
    db
      .insertInto('notion_migration_entries')
      .values({
        run_id: runId,
        key,
        kind,
        data: JSON.stringify(data),
        source_id: sourceId,
        destination_id: destinationId,
        state,
      })
      .onConflict((conflict) =>
        conflict
          .columns(['run_id', 'key'])
          .doUpdateSet({ data: JSON.stringify(data), state })
      )
      .execute();
  const owner = notionWorkerContext.getStore();
  if (owner) {
    if (owner.id !== runId) throw Error('notion-worker-ownership-lost');
    await mutateNotionState((tx) => insert(tx));
  } else await insert(database);
}

export async function addDifference(
  runId: string,
  difference: MigrationDifference
) {
  await saveEntry(
    runId,
    'difference/' + digest(difference),
    'difference',
    difference,
    difference.source?.id ?? null,
    difference.destination?.id ?? null,
    'confirmed'
  );
}

export async function sourceApi(
  connectionId: string,
  workspaceId: string,
  beforeRead?: () => Promise<void>
) {
  const row = await database
    .selectFrom('notion_connections')
    .selectAll()
    .where('id', '=', connectionId)
    .where('workspace_id', '=', workspaceId)
    .where('enabled', '=', true)
    .executeTakeFirst();
  const key = config.notionMigration.encryptionKey;
  if (!row || !key) throw new Error('connection-unavailable');
  try {
    return controlledNotionApi(
      decryptNotionToken(row.secret, key, workspaceId),
      await readConnectionIdentity(connectionId, row.secret),
      async () => {
        await beforeRead?.();
        const current = await database
          .selectFrom('notion_connections')
          .select('secret')
          .where('id', '=', connectionId)
          .where('workspace_id', '=', workspaceId)
          .where('enabled', '=', true)
          .executeTakeFirst();
        if (!current || current.secret !== row.secret)
          throw new Error('connection-unavailable');
      }
    );
  } catch {
    throw new Error('connection-unavailable');
  }
}

export async function actorContext(run: Run): Promise<WorkspaceContext> {
  const user = await database
    .selectFrom('users')
    .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .select([
      'users.id',
      'users.role',
      'users.account_id',
      'workspaces.status',
      'workspaces.kind',
    ])
    .where('users.id', '=', run.actor_id)
    .where('users.workspace_id', '=', run.workspace_id)
    .where('users.status', '=', UserStatus.Active)
    .where('accounts.status', '=', AccountStatus.Active)
    .executeTakeFirst();
  if (!user || user.role === 'none' || user.status !== WorkspaceStatus.Active)
    throw new Error('destination-unavailable');
  const workspace: WorkspaceContext = {
    id: run.workspace_id,
    status: user.status,
    kind: user.kind,
    user: {
      id: user.id,
      role: user.role,
      accountId: user.account_id,
      groupRoles: await getUserSpaceGroupRoles(run.workspace_id, user.id),
    },
  };
  if (!(await editableDatabase(workspace, run.database_id)))
    throw new Error('destination-unavailable');
  return workspace;
}

async function checkRunning(run: Run) {
  await run.assertLease?.();
  const current = await loadRun(run.id);
  if (
    current.status !== 'running' ||
    current.actor_id !== run.actor_id ||
    current.execution !== run.execution
  )
    throw new Error('paused');
  const workspace = await actorContext(current);
  const notion = await sourceApi(
    current.connection_id!,
    current.workspace_id,
    async () => {
      await run.assertLease?.();
      const latest = await loadRun(run.id);
      if (
        latest.status !== 'running' ||
        latest.actor_id !== run.actor_id ||
        latest.execution !== run.execution
      )
        throw new Error('paused');
      await actorContext(latest);
    }
  );
  return { workspace, notion };
}

type SourceDatabase = {
  object: string;
  id: string;
  parent: { database_id: string };
  properties: Record<string, SourceProperty>;
};
type CapturedRow = {
  capturePage?: string;
  matchKey: string | null;
  edited: string;
  values: Record<string, FieldValue>;
};
type Operation =
  | { action: 'field'; field: FieldAttributes; expectedParent: string }
  | {
      action: 'record';
      fieldId: string;
      fieldName: string;
      displayValue: string;
      next: FieldValue;
      expected: FieldValue | null;
      matchKey: string | null;
      edited: string;
    }
  | { action: 'view'; attributes: DatabaseViewAttributes; sourceHash: string };

async function* pages(runId: string, kind: string) {
  let after = '';
  while (true) {
    const rows = await migrationEntries(runId)
      .selectAll()
      .where('kind', '=', kind)
      .where('key', '>', after)
      .orderBy('key')
      .limit(100)
      .execute();
    if (!rows.length) break;
    for (const row of rows) yield row;
    after = rows.at(-1)!.key;
  }
}

export async function peopleValue(
  run: Run,
  notion: NotionApi,
  row: SourceRow,
  propertyId: string
): Promise<FieldValue | undefined> {
  const property = propertyById(row.properties, propertyId);
  if (
    !property ||
    property.type !== 'people' ||
    !Array.isArray(property.people)
  ) {
    await addDifference(run.id, {
      code: 'people-read-incomplete',
      source: { id: plainId(row.id) },
      setting: propertyId,
    });
    return;
  }
  let people = property.people;
  if (property.has_more || people.length >= 25) {
    people = [];
    for await (const item of notion.paginate<{
      type: string;
      people: NonNullable<typeof property.people>[number];
    }>(
      '/pages/' +
        row.id +
        '/properties/' +
        encodeURIComponent(decodeURIComponent(propertyId))
    )) {
      if (item.type !== 'people' || !item.people)
        throw new Error('source-incomplete');
      people.push(item.people);
    }
  }
  const ids = new Set<string>();
  let complete = true;
  for (const person of people) {
    if (person.type === 'bot' || person.type === 'group') {
      complete = false;
      continue;
    }
    let email = person.person?.email;
    if (!email) {
      try {
        const user = await notion.get<{
          id: string;
          type: string;
          person?: { email?: string };
        }>('/users/' + person.id);
        if (plainId(user.id) === plainId(person.id) && user.type === 'person')
          email = user.person?.email;
      } catch (cause) {
        if (cause instanceof NotionRateError) throw cause;
        complete = false;
        continue;
      }
    }
    if (!email) {
      complete = false;
      continue;
    }
    const matches = await database
      .selectFrom('users')
      .select('id')
      .where('workspace_id', '=', run.workspace_id)
      .where('status', '=', UserStatus.Active)
      .where('role', '!=', 'none')
      .where(sql<string>`lower(btrim(email))`, '=', email.trim().toLowerCase())
      .limit(2)
      .execute();
    if (matches.length !== 1) complete = false;
    else ids.add(matches[0]!.id);
  }
  if (!complete) {
    await addDifference(run.id, {
      code: 'people-unresolved',
      source: { id: plainId(row.id) },
      setting: propertyId,
    });
    return;
  }
  return { type: 'string_array', value: [...ids].sort() };
}

export async function captureNotionMigration(run: Run) {
  const { workspace, notion } = await checkRunning(run);
  const input = run.config as unknown as NotionPreviewInput;
  const source = await notion.get<SourceDatabase>(
    '/data_sources/' + input.dataSourceId
  );
  if (
    source.object !== 'data_source' ||
    plainId(source.id) !== input.dataSourceId ||
    !source.parent?.database_id ||
    !source.properties
  )
    throw new Error('source-incomplete');
  const target = (await editableDatabase(workspace, run.database_id))!;
  type CaptureProgress = { scope: string; cursor?: string; done?: boolean };
  const scope = notionSnapshotDigest({
    source: notionSnapshotDigest(source),
    fields: target.fields,
    parent: target.parentId,
    match: input.matchFields,
  });
  const progress = (run.config.capture as CaptureProgress | undefined) ?? {
    scope,
  };
  if (progress.scope !== scope) throw Error('source-changed');
  if (!run.config.capture)
    await mutateNotionState((tx) =>
      tx
        .deleteFrom('notion_migration_entries')
        .where('run_id', '=', run.id)
        .execute()
    );
  else
    await mutateNotionState((tx) =>
      tx
        .deleteFrom('notion_migration_entries')
        .where('run_id', '=', run.id)
        .where('kind', 'in', ['metadata', 'operation', 'target', 'binding'])
        .execute()
    );
  const properties = Object.values(source.properties);
  const matchFields = Object.entries(input.matchFields).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  if (
    matchFields.some(
      ([targetId, sourceId]) =>
        (targetId !== 'name' && !target.fields[targetId]) ||
        !properties.some((property) => property.id === sourceId)
    )
  )
    throw new Error('invalid-match-fields');
  const fields = { ...target.fields };
  const bindings: Record<string, string> = {};
  let last =
    Object.values(fields)
      .map((field) => field.index)
      .sort()
      .at(-1) ?? null;
  for (const property of properties) {
    if (!['people', 'select', 'status'].includes(property.type)) continue;
    const type = property.type === 'people' ? 'collaborator' : 'select';
    const id = stableId(
      'fd',
      run.database_id,
      type === 'collaborator' ? 'notion-people' : 'notion-typed',
      property.id
    );
    const sameName = Object.values(fields).filter(
      (field) => field.name === property.name && field.type === type
    );
    if (!fields[id] && sameName.length > 1) {
      await addDifference(run.id, {
        code: 'field-name-conflict',
        setting: property.name,
      });
      continue;
    }
    const existing =
      fields[id] ?? (sameName.length === 1 ? sameName[0] : undefined);
    if (existing) {
      if (existing.type !== type) {
        await addDifference(run.id, {
          code: 'field-type-conflict',
          setting: property.name,
        });
        continue;
      }
      bindings[property.id] = existing.id;
      continue;
    }
    const name = Object.values(fields).some(
      (field) => field.name === property.name
    )
      ? property.name +
        (type === 'collaborator' ? ' (Notion People)' : ' (Notion)')
      : property.name;
    if (Object.values(fields).some((field) => field.name === name)) {
      await addDifference(run.id, {
        code: 'field-name-conflict',
        setting: property.name,
      });
      continue;
    }
    last = generateFractionalIndex(last, null);
    let field: FieldAttributes;
    if (type === 'collaborator') field = { id, name, type, index: last };
    else {
      const options = (property.select ?? property.status)?.options ?? [];
      let index: string | null = null;
      field = {
        id,
        name,
        type,
        index: last,
        options: Object.fromEntries(
          options.map((option) => {
            index = generateFractionalIndex(index, null);
            const optionId = stableId('so', id, option.id);
            return [
              optionId,
              {
                id: optionId,
                name: option.name,
                color: option.color === 'default' ? 'gray' : option.color,
                index,
              },
            ];
          })
        ),
      };
    }
    fields[id] = field;
    bindings[property.id] = id;
    await saveEntry(
      run.id,
      'operation/0/' + id,
      'operation',
      {
        action: 'field',
        field,
        expectedParent: target.parentId,
      } satisfies Operation,
      property.id,
      id
    );
  }
  const sourceHash = notionSnapshotDigest(source);
  await saveEntry(run.id, 'metadata', 'metadata', {
    sourceHash,
    sourceDatabaseId: plainId(source.parent.database_id),
    fields,
    bindings,
    parentId: target.parentId,
    fetchedAt: new Date().toISOString(),
  });
  const captureRow = async (row: SourceRow, capturePage: string) => {
    await checkRunning(run);
    if (
      row.object !== 'page' ||
      !notionSourceId.safeParse(row.id).success ||
      plainId(row.parent?.data_source_id ?? '') !== input.dataSourceId ||
      !row.last_edited_time ||
      !row.properties
    )
      throw new Error('source-incomplete');
    const sourceId = plainId(row.id);
    if (row.in_trash || row.archived) {
      await addDifference(run.id, {
        code: 'source-row-archived',
        source: { id: sourceId },
      });
      return;
    }
    const values: Record<string, FieldValue> = {};
    for (const property of properties) {
      const field = fields[bindings[property.id]!];
      if (!field) continue;
      if (property.type === 'people') {
        const value = await peopleValue(run, notion, row, property.id);
        if (value) values[field.id] = value;
      } else if (field.type === 'select') {
        const value = propertyById(row.properties, property.id);
        const option = value?.select ?? value?.status;
        if (!option) continue;
        const matches = Object.values(field.options ?? {}).filter(
          (entry) => entry.name === option.name
        );
        if (matches.length === 1)
          values[field.id] = { type: 'string', value: matches[0]!.id };
        else
          await addDifference(run.id, {
            code: 'field-option-unmatched',
            source: { id: sourceId },
            setting: property.id,
          });
      }
    }
    const data: CapturedRow = {
      capturePage,
      matchKey: matchKey(
        matchFields.map(([, sourceId]) =>
          comparableValue(propertyById(row.properties, sourceId))
        )
      ),
      edited: row.last_edited_time,
      values,
    };
    const prior = await migrationEntries(run.id)
      .select('data')
      .where('key', '=', 'source/' + sourceId)
      .executeTakeFirst();
    if (prior && !sameValue(prior.data, data))
      throw new Error('source-duplicate-row');
    await saveEntry(run.id, 'source/' + sourceId, 'source', data, sourceId);
  };
  run.config.capture = progress;
  const checkpoint = () =>
    mutateNotionState((tx) =>
      tx
        .updateTable('notion_migration_runs')
        .set({ config: JSON.stringify(run.config) })
        .where('id', '=', run.id)
        .execute()
    );
  await checkpoint();
  while (!progress.done) {
    const page = await notion.get<{
      results: SourceRow[];
      has_more: boolean;
      next_cursor?: string;
      request_status?: { type?: string; incomplete_reason?: string };
    }>('/data_sources/' + input.dataSourceId + '/query', {
      query: {
        page_size: 100,
        ...(progress.cursor && { start_cursor: progress.cursor }),
      },
    });
    if (
      !Array.isArray(page.results) ||
      typeof page.has_more !== 'boolean' ||
      page.request_status?.type === 'incomplete' ||
      page.request_status?.incomplete_reason ||
      (page.has_more &&
        (!page.next_cursor || page.next_cursor === progress.cursor))
    )
      throw Error('source-incomplete');
    const pageKey = digest(progress.cursor ?? 'first'),
      seen = new Set<string>();
    for (const row of page.results) {
      const id = plainId(row.id);
      if (seen.has(id)) throw Error('source-duplicate-row');
      seen.add(id);
      await captureRow(row, pageKey);
    }
    const next = {
      ...progress,
      cursor: page.next_cursor,
      done: !page.has_more,
    };
    await mutateNotionState(async (tx) => {
      if (page.has_more) {
        const key = 'capture-cursor/' + digest(page.next_cursor);
        if (
          await tx
            .selectFrom('notion_migration_entries')
            .select('key')
            .where('run_id', '=', run.id)
            .where('key', '=', key)
            .executeTakeFirst()
        )
          throw Error('source-incomplete');
        await tx
          .insertInto('notion_migration_entries')
          .values({
            run_id: run.id,
            key,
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
        .set({ config: JSON.stringify({ ...run.config, capture: next }) })
        .where('id', '=', run.id)
        .execute();
    });
    Object.assign(progress, next);
  }
  let after = '';
  let readingTargets = true;
  const neededFields = new Set([
    ...matchFields.map(([id]) => id),
    ...Object.values(bindings),
  ]);
  while (readingTargets) {
    await checkRunning(run);
    const rows = await database
      .selectFrom('nodes')
      .selectAll()
      .where('workspace_id', '=', run.workspace_id)
      .where('parent_id', '=', run.database_id)
      .where('type', '=', 'record')
      .where('id', '>', after)
      .orderBy('id')
      .limit(100)
      .execute();
    if (!rows.length) break;
    for (const stored of rows) {
      const record = mapNode(stored);
      if (record.type !== 'record') continue;
      await saveEntry(
        run.id,
        'target/' + record.id,
        'target',
        {
          matchKey: destinationMatchKey(
            record.name,
            record.fields,
            target.fields,
            matchFields.map(([id]) => id)
          ),
          fields: Object.fromEntries(
            Object.entries(record.fields).filter(([id]) => neededFields.has(id))
          ),
        },
        null,
        record.id
      );
    }
    after = rows.at(-1)!.id;
    readingTargets = rows.length === 100;
  }
  let scanned = 0;
  for await (const sourceRow of pages(run.id, 'source')) {
    if (++scanned % 100 === 1) await checkRunning(run);
    const data = sourceRow.data as unknown as CapturedRow;
    const prior = await database
      .selectFrom('notion_migration_entries as e')
      .innerJoin('notion_migration_runs as r', 'r.id', 'e.run_id')
      .select('e.destination_id')
      .distinct()
      .where('r.workspace_id', '=', run.workspace_id)
      .where('r.database_id', '=', run.database_id)
      .where('r.status', 'in', ['completed', 'recorded'])
      .where('e.run_id', '!=', run.id)
      .where('e.kind', 'in', ['binding', 'zip-binding'])
      .where('e.source_id', '=', sourceRow.source_id)
      .where('e.state', '=', 'confirmed')
      .limit(2)
      .execute();
    const exact =
      prior.length === 1 && prior[0]!.destination_id
        ? await migrationEntries(run.id)
            .selectAll()
            .where('kind', '=', 'target')
            .where('destination_id', '=', prior[0]!.destination_id)
            .limit(1)
            .execute()
        : [];
    const candidates = exact.length
      ? exact
      : data.matchKey === null
        ? []
        : await migrationEntries(run.id)
            .selectAll()
            .where('kind', '=', 'target')
            .where(sql<string>`data->>'matchKey'`, '=', data.matchKey)
            .limit(2)
            .execute();
    const duplicates = exact.length
      ? [sourceRow]
      : data.matchKey === null
        ? []
        : await migrationEntries(run.id)
            .select('key')
            .where('kind', '=', 'source')
            .where(sql<string>`data->>'matchKey'`, '=', data.matchKey)
            .limit(2)
            .execute();
    if (
      prior.length > 1 ||
      candidates.length !== 1 ||
      duplicates.length !== 1
    ) {
      await addDifference(run.id, {
        code:
          candidates.length > 1 || duplicates.length > 1
            ? 'row-match-ambiguous'
            : 'row-match-unmatched',
        source: { id: sourceRow.source_id! },
      });
      continue;
    }
    const candidate = candidates[0]!;
    await saveEntry(
      run.id,
      'candidate/' + sourceRow.source_id,
      'candidate',
      {
        matchKey: candidate.data.matchKey,
        evidence: exact.length ? 'saved-notion-id' : 'unique-values',
      },
      sourceRow.source_id,
      candidate.destination_id
    );
  }
  for await (const candidate of pages(run.id, 'candidate')) {
    if (++scanned % 100 === 1) await checkRunning(run);
    const claims = await migrationEntries(run.id)
      .select('key')
      .where('kind', '=', 'candidate')
      .where('destination_id', '=', candidate.destination_id)
      .limit(2)
      .execute();
    if (claims.length !== 1) {
      await addDifference(run.id, {
        code: 'row-match-ambiguous',
        source: { id: candidate.source_id! },
        destination: { id: candidate.destination_id! },
      });
      continue;
    }
    const sourceRow = await migrationEntries(run.id)
      .selectAll()
      .where('key', '=', 'source/' + candidate.source_id)
      .executeTakeFirstOrThrow();
    const data = sourceRow.data as unknown as CapturedRow;
    const targetRow = await migrationEntries(run.id)
      .selectAll()
      .where('key', '=', 'target/' + candidate.destination_id)
      .executeTakeFirstOrThrow();
    const currentFields = targetRow.data.fields as Record<string, FieldValue>;
    const targetKey = candidate.data.matchKey as string | null;
    await saveEntry(
      run.id,
      'binding/' + sourceRow.source_id,
      'binding',
      candidate.data,
      sourceRow.source_id,
      candidate.destination_id,
      'confirmed'
    );
    for (const [fieldId, next] of Object.entries(data.values)) {
      const expected = currentFields[fieldId];
      if (sameValue(expected, next)) continue;
      if (next.type === 'string_array' && next.value.length === 0) {
        if (!emptyValue(expected))
          await addDifference(run.id, {
            code: 'field-value-conflict',
            source: { id: sourceRow.source_id! },
            destination: { id: candidate.destination_id! },
            setting: fieldId,
          });
        continue;
      }
      if (!emptyValue(expected)) {
        await addDifference(run.id, {
          code: 'field-value-conflict',
          source: { id: sourceRow.source_id! },
          destination: { id: candidate.destination_id! },
          setting: fieldId,
        });
        continue;
      }
      const field = fields[fieldId]!;
      const displayValue =
        next.type === 'string_array'
          ? `${next.value.length} collaborators`
          : field.type === 'select' && next.type === 'string'
            ? (field.options?.[next.value]?.name ?? '')
            : String(next.value);
      await saveEntry(
        run.id,
        'operation/1/' + candidate.destination_id + '/' + fieldId,
        'operation',
        {
          action: 'record',
          fieldId,
          fieldName: field.name,
          displayValue,
          next,
          expected: expected ?? null,
          matchKey: targetKey,
          edited: data.edited,
        } satisfies Operation,
        sourceRow.source_id,
        candidate.destination_id
      );
    }
  }
  for await (const targetRow of pages(run.id, 'target')) {
    if (++scanned % 100 === 1) await checkRunning(run);
    const bound = await migrationEntries(run.id)
      .select('key')
      .where('kind', '=', 'binding')
      .where('destination_id', '=', targetRow.destination_id)
      .executeTakeFirst();
    if (!bound)
      await addDifference(run.id, {
        code: 'destination-row-unmatched',
        destination: { id: targetRow.destination_id! },
      });
  }
  try {
    for await (const ref of notion.paginate<{ id: string }>('/views', {
      params: { database_id: plainId(source.parent.database_id) },
      version: '2026-12-01',
    })) {
      await checkRunning(run);
      const view = await notion.get<{
        id: string;
        object: string;
        name: string;
        parent: { database_id: string };
        data_source_id?: string;
      }>('/views/' + ref.id, { version: '2026-12-01' });
      if (
        view.object !== 'view' ||
        plainId(view.id) !== plainId(ref.id) ||
        plainId(view.parent?.database_id ?? '') !==
          plainId(source.parent.database_id) ||
        (view.data_source_id &&
          plainId(view.data_source_id) !== input.dataSourceId)
      ) {
        await addDifference(run.id, {
          code: 'view-data-source',
          source: { id: ref.id },
        });
        continue;
      }
      const result = convertExistingView(
        run.database_id,
        view,
        source.properties,
        fields,
        bindings
      );
      for (const difference of result.details)
        await addDifference(run.id, {
          ...difference,
          source: { id: plainId(ref.id) },
        });
      // A view is kept when everything it lost was presentation: its layout,
      // its order, which columns it showed. A view that could not be read at
      // all, or whose loss nobody has reasoned about, still waits to be
      // accepted by name. Dropping a view over a sort it could not reproduce
      // leaves the database with no saved views at all, which is further from
      // Notion than an approximate one.
      if (
        !result.settings ||
        (result.details.some((difference) => !difference.approximate) &&
          !input.approximateViews.includes(plainId(ref.id)))
      )
        continue;
      const id = stableId(
        'dv',
        run.database_id,
        'notion-view',
        plainId(ref.id)
      );
      const existing = await fetchNode(id);
      const attrs = existing && mapNode(existing);
      const index =
        attrs?.type === 'database_view'
          ? attrs.index
          : generateFractionalIndex(null, null);
      const attributes: DatabaseViewAttributes = {
        ...result.settings,
        type: 'database_view',
        parentId: run.database_id,
        name: view.name,
        index,
      };
      await saveEntry(
        run.id,
        'operation/2/' + id,
        'operation',
        {
          action: 'view',
          attributes,
          sourceHash: notionSnapshotDigest(view),
        } satisfies Operation,
        plainId(ref.id),
        id
      );
    }
  } catch (cause) {
    if (![403, 404].includes((cause as { status?: number }).status ?? 0))
      throw cause;
    await addDifference(run.id, {
      code: 'view-list-unavailable',
      source: { id: plainId(source.parent.database_id) },
    });
  }
  const hash = createHash('sha256');
  hash.update(
    JSON.stringify([
      run.workspace_id,
      run.database_id,
      run.connection_id,
      run.config,
      target.parentId,
      sourceHash,
    ])
  );
  for await (const operation of pages(run.id, 'operation'))
    hash.update(JSON.stringify([operation.key, operation.data]));
  await checkRunning(run);
  await mutateNotionState((tx) =>
    tx
      .updateTable('notion_migration_runs')
      .set({
        status: 'ready',
        phase: 'plan',
        plan_hash: hash.digest('hex'),
        updated_at: new Date(),
      })
      .where('id', '=', run.id)
      .where('status', '=', 'running')
      .execute()
  );
}

async function apply(run: Run) {
  const meta = (
    await migrationEntries(run.id)
      .select('data')
      .where('key', '=', 'metadata')
      .executeTakeFirstOrThrow()
  ).data;
  const input = run.config as unknown as NotionPreviewInput;
  const { notion } = await checkRunning(run);
  const source = await notion.get<SourceDatabase>(
    '/data_sources/' + input.dataSourceId
  );
  if (notionSnapshotDigest(source) !== meta.sourceHash)
    throw new Error('source-changed');
  for await (const entry of pages(run.id, 'operation')) {
    const { workspace, notion } = await checkRunning(run);
    let target = (await editableDatabase(workspace, run.database_id))!;
    if (target.parentId !== meta.parentId) throw new Error('destination-moved');
    const operation = entry.data as unknown as Operation;
    const markIntent = async () => {
      await checkRunning(run);
      return mutateNotionState((tx) =>
        tx
          .updateTable('notion_migration_entries')
          .set({ state: 'intent' })
          .where('run_id', '=', run.id)
          .where('key', '=', entry.key)
          .execute()
      );
    };
    if (entry.state === 'skipped') continue;
    if (entry.state === 'confirmed') {
      const current =
        operation.action === 'field'
          ? target.fields[operation.field.id]
          : operation.action === 'record'
            ? (await editableRecord(workspace, entry.destination_id!))?.record
                .fields[operation.fieldId]
            : (await fetchNode(entry.destination_id!))?.attributes;
      const expected =
        operation.action === 'field'
          ? operation.field
          : operation.action === 'record'
            ? operation.next
            : operation.attributes;
      if (!sameValue(current, expected))
        await addDifference(run.id, {
          code: 'verified-destination-changed',
          destination: { id: entry.destination_id! },
          setting: operation.action,
        });
      continue;
    }
    let saved = false;
    if (operation.action === 'field') {
      const { field } = operation;
      if (sameValue(target.fields[field.id], field)) saved = true;
      else if (
        !target.fields[field.id] &&
        !Object.values(target.fields).some(
          (existing) => existing.name === field.name
        )
      ) {
        await markIntent();
        await updateNode({
          workspaceId: run.workspace_id,
          userId: run.actor_id,
          nodeId: target.id,
          updater: (current) => {
            if (
              current.type !== 'database' ||
              current.locked ||
              current.publicationId ||
              current.parentId !== operation.expectedParent ||
              current.fields[field.id] ||
              Object.values(current.fields).some(
                (existing) => existing.name === field.name
              )
            )
              return null;
            return {
              ...current,
              fields: { ...current.fields, [field.id]: field },
            };
          },
        });
        saved = sameValue(
          (await editableDatabase(workspace, target.id))?.fields[field.id],
          field
        );
      }
    } else if (operation.action === 'record') {
      let row = await editableRecord(workspace, entry.destination_id!);
      const captured = await migrationEntries(run.id)
        .select('data')
        .where('key', '=', 'source/' + entry.source_id)
        .executeTakeFirstOrThrow();
      const source = await notion.get<SourceRow>('/pages/' + entry.source_id);
      if (
        source.object !== 'page' ||
        plainId(source.id) !== entry.source_id ||
        source.archived ||
        source.in_trash ||
        plainId(source.parent?.data_source_id ?? '') !== input.dataSourceId ||
        source.last_edited_time !== operation.edited ||
        captured.data.edited !== operation.edited
      )
        throw new Error('source-changed');
      const latest = await checkRunning(run);
      target = (await editableDatabase(latest.workspace, run.database_id))!;
      if (target.parentId !== meta.parentId)
        throw new Error('destination-moved');
      row = await editableRecord(latest.workspace, entry.destination_id!);
      if (
        row?.parent.id === run.database_id &&
        sameValue(row.record.fields[operation.fieldId], operation.next)
      )
        saved = true;
      else if (
        row?.parent.id === run.database_id &&
        sameValue(
          target.fields[operation.fieldId],
          (meta.fields as Record<string, FieldAttributes>)[operation.fieldId]
        ) &&
        destinationMatchKey(
          row.record.name,
          row.record.fields,
          target.fields,
          Object.keys(input.matchFields).sort()
        ) === operation.matchKey
      ) {
        const ids =
          operation.next.type === 'string_array' ? operation.next.value : [];
        const members = ids.length
          ? await database
              .selectFrom('users')
              .select('id')
              .where('workspace_id', '=', run.workspace_id)
              .where('status', '=', UserStatus.Active)
              .where('role', '!=', 'none')
              .where('id', 'in', ids)
              .execute()
          : [];
        if (ids.length && members.length !== ids.length)
          throw new Error('member-unavailable');
        await markIntent();
        await updateNode({
          workspaceId: run.workspace_id,
          userId: run.actor_id,
          nodeId: row.record.id,
          updater: (current) => {
            if (
              current.type !== 'record' ||
              current.publicationId ||
              current.parentId !== run.database_id ||
              current.databaseId !== run.database_id ||
              !sameValue(
                current.fields[operation.fieldId] ?? null,
                operation.expected
              ) ||
              destinationMatchKey(
                current.name,
                current.fields,
                target.fields,
                Object.keys(input.matchFields).sort()
              ) !== operation.matchKey
            )
              return null;
            return {
              ...current,
              fields: {
                ...current.fields,
                [operation.fieldId]: operation.next,
              },
            };
          },
        });
        saved = sameValue(
          (await editableRecord(workspace, row.record.id))?.record.fields[
            operation.fieldId
          ],
          operation.next
        );
      }
    } else {
      const source = await notion.get<Record<string, unknown>>(
        '/views/' + entry.source_id,
        { version: '2026-12-01' }
      );
      if (notionSnapshotDigest(source) !== operation.sourceHash)
        throw new Error('source-changed');
      await checkRunning(run);
      target = (await editableDatabase(workspace, run.database_id))!;
      if (target.parentId !== meta.parentId)
        throw new Error('destination-moved');
      if (
        !Object.entries(meta.fields as Record<string, FieldAttributes>).every(
          ([id, field]) => sameValue(target.fields[id], field)
        )
      ) {
        await addDifference(run.id, {
          code: 'view-destination-conflict',
          source: { id: entry.source_id! },
          destination: { id: entry.destination_id! },
        });
        await mutateNotionState((tx) =>
          tx
            .updateTable('notion_migration_entries')
            .set({ state: 'skipped' })
            .where('run_id', '=', run.id)
            .where('key', '=', entry.key)
            .execute()
        );
        continue;
      }
      const existing = await fetchNode(entry.destination_id!);
      if (existing)
        saved =
          existing.workspace_id === run.workspace_id &&
          sameValue(existing.attributes, operation.attributes);
      else {
        const names = await database
          .selectFrom('nodes')
          .select('id')
          .where('workspace_id', '=', run.workspace_id)
          .where('parent_id', '=', run.database_id)
          .where('type', '=', 'database_view')
          .where(
            sql<string>`attributes->>'name'`,
            '=',
            operation.attributes.name
          )
          .execute();
        if (!names.length) {
          const tree = await fetchNodeTree(run.database_id);
          await markIntent();
          await createNode({
            nodeId: entry.destination_id!,
            rootId: tree[0]!.id,
            workspaceId: run.workspace_id,
            userId: run.actor_id,
            attributes: operation.attributes,
          });
          const stored = await fetchNode(entry.destination_id!);
          saved =
            !!stored && sameValue(stored.attributes, operation.attributes);
        }
      }
    }
    if (!saved)
      await addDifference(run.id, {
        code: 'destination-conflict',
        source: { id: entry.source_id ?? undefined },
        destination: { id: entry.destination_id! },
        setting: operation.action,
      });
    if (saved)
      await mutateNotionState((tx) =>
        tx
          .deleteFrom('notion_migration_entries')
          .where('run_id', '=', run.id)
          .where('kind', '=', 'difference')
          .where(sql<string>`data->>'code'`, '=', 'write-unconfirmed')
          .where('destination_id', '=', entry.destination_id)
          .execute()
      );
    await mutateNotionState((tx) =>
      tx
        .updateTable('notion_migration_entries')
        .set({ state: saved ? 'confirmed' : 'skipped' })
        .where('run_id', '=', run.id)
        .where('key', '=', entry.key)
        .execute()
    );
  }
  await mutateNotionState((tx) =>
    tx
      .updateTable('notion_migration_runs')
      .set({ status: 'completed', phase: 'enrich', updated_at: new Date() })
      .where('id', '=', run.id)
      .where('status', '=', 'running')
      .execute()
  );
}

export async function executeNotionMigration(id: string) {
  const initial = await loadRun(id);
  if (!['queued', 'running'].includes(initial.status)) return;
  const wait = Date.parse(String(initial.config.retryAt ?? '')) - Date.now();
  if (wait > 0) {
    await enqueueNotionWorker(initial, wait);
    return;
  }
  const locked = await withMigrationLock(
    initial.database_id,
    async (assertLease) => {
      const run = await claimNotionRun(id, assertLease);
      if (!run) return;
      return notionWorkerContext.run(run, async () => {
        try {
          if (run.phase === 'capture') await captureNotionMigration(run);
          else await apply(run);
        } catch (cause) {
          try {
            await mutateNotionState(async () => {});
          } catch {
            await retryBusyNotionWorker(id);
            return;
          }
          if (cause instanceof NotionRateError && !cause.blocked) {
            const retries =
              Number(run.config.providerRetries ?? 0) +
              (cause.providerResponse ? 1 : 0);
            run.config.providerRetries = retries;
            run.config.retryExhausted = retries >= 5;
            run.config.retryAt = new Date(
              Math.max(
                Date.now() +
                  (retries >= 5
                    ? 300000
                    : cause.providerResponse
                      ? Math.min(30000, 2 ** Math.max(0, retries - 1) * 1000) +
                        Math.floor(Math.random() * 250)
                      : 1000),
                cause.retryAt
              )
            ).toISOString();
            await mutateNotionState((tx) =>
              tx
                .updateTable('notion_migration_runs')
                .set({
                  status: 'queued',
                  config: JSON.stringify(run.config),
                  error:
                    retries >= 5
                      ? 'Temporary Notion read failures. The saved run will retry after a longer cooldown.'
                      : 'Waiting for the shared Notion read budget.',
                  updated_at: new Date(),
                })
                .where('id', '=', id)
                .execute()
            );
            await queueNotionContinuation(
              Date.parse(String(run.config.retryAt)) - Date.now()
            );
            return;
          }
          // Source responses and secrets never become logs or report messages.
          const reasons: Record<string, string> = {
            'source-changed':
              'Source changed after preview. Create a new preview; already saved destination changes remain.',
            'destination-unavailable':
              'Destination editing permission was revoked or the database is locked. Restore access before resuming.',
            'connection-unavailable':
              'The selected Notion connection is stopped, deleted or unavailable. Restore it before resuming.',
            'destination-moved':
              'The destination moved after preview. Create a new preview.',
            'member-unavailable':
              'A matched Workspace member is no longer active. Create a new preview.',
            'invalid-match-fields':
              'The matching columns are unavailable. Select matching columns in a new preview.',
            paused: 'Paused after the current operation. Resume to continue.',
          };
          const message =
            cause instanceof Error ? reasons[cause.message] : undefined;
          for await (const entry of pages(id, 'operation'))
            if (entry.state === 'intent')
              await addDifference(id, {
                code: 'write-unconfirmed',
                source: { id: entry.source_id ?? undefined },
                destination: { id: entry.destination_id! },
              });
          await mutateNotionState((tx) =>
            tx
              .updateTable('notion_migration_runs')
              .set({
                status: 'paused',
                config: JSON.stringify(run.config),
                error:
                  message ??
                  'Run stopped. Check source access, destination permissions and changes before resuming.',
                updated_at: new Date(),
              })
              .where('id', '=', id)
              .where('status', 'in', ['running', 'queued'])
              .execute()
          );
        }
      });
    }
  );
  if (!locked) await retryBusyNotionWorker(id);
}

export const newRunId = () => generateId(IdType.Job);
