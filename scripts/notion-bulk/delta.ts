import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod/v4';

import { createNotionApi } from '../../.claude/notion-connected-migration/notion-api.mjs';
import { writeMigrationReport } from '../../.claude/skills/notion-to-tsuzunowa/migration-report.mjs';
import { notionId } from '../../packages/ui/src/lib/notion-import-html';
import { attributes, meta, putMeta, type PlannedNode } from './checkpoint';
import { archiveSourceId } from './plan';
import type { RecordMetadata, RecordValues, Target } from './transfer';

const notionIdentifier = z
  .string()
  .regex(/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i)
  .transform((id) => id.replaceAll('-', '').toLowerCase());

export const deltaSchema = z.strictObject({
  databaseId: z.string().regex(/^[a-z0-9]{28}$/),
  dataSourceId: notionIdentifier,
  since: z.iso
    .datetime({ offset: true })
    .transform((date) => new Date(date).toISOString()),
  fields: z.record(z.string().min(1), z.string().min(1)).default({}),
  maxWrites: z.number().int().min(1).max(1000).default(100),
});

type Delta = z.infer<typeof deltaSchema>;
type RowState = {
  base: RecordValues;
  editedAt?: string;
  pending?: RecordValues;
};
type RowClient = {
  record(id: string): Promise<RecordMetadata | null>;
  updateRecord(
    id: string,
    databaseId: string,
    expected: RecordValues,
    next: RecordValues
  ): Promise<boolean>;
};
type NotionProperty = { id: string; type: string; [key: string]: unknown };
type NotionRow = {
  object: string;
  id: string;
  url?: string;
  last_edited_time: string;
  parent?: { data_source_id?: string };
  archived?: boolean;
  in_trash?: boolean;
  properties: Record<string, NotionProperty>;
};
type Difference = {
  code: string;
  source?: { id: string };
  destination?: { id: string };
  count?: number;
};

// The planner writes the identifier; this reads it back by the same rule.
const archiveId = archiveSourceId;
const textSourceTypes = new Set([
  'title',
  'rich_text',
  'url',
  'email',
  'phone_number',
  'number',
  'checkbox',
  'select',
  'status',
]);

function projectRecord(
  record: Pick<RecordMetadata, 'name' | 'fields'>,
  keys: string[]
): RecordValues {
  return {
    name: record.name,
    fields: Object.fromEntries(
      keys.map((id) => {
        const value = record.fields[id];
        assert(
          !value || value.type === 'text',
          'Expected a ZIP text value for field ' + id
        );
        return [id, value?.type === 'text' ? value.value : null];
      })
    ),
  };
}

function readText(property: NotionProperty): string | null {
  assert(
    property && textSourceTypes.has(property.type),
    'Unsupported Notion property type'
  );
  const value = property[property.type];
  if (value === null) return null;
  if (
    (property.type === 'title' || property.type === 'rich_text') &&
    Array.isArray(value)
  ) {
    assert(
      value.every((item) => typeof item?.plain_text === 'string'),
      'Invalid Notion text value'
    );
    return value.map((item) => item.plain_text).join('') || null;
  }
  if (
    ['url', 'email', 'phone_number'].includes(property.type) &&
    typeof value === 'string'
  )
    return value || null;
  if (
    property.type === 'number' &&
    typeof value === 'number' &&
    Number.isFinite(value)
  )
    return String(value);
  if (property.type === 'checkbox' && typeof value === 'boolean')
    return value ? 'TRUE' : 'FALSE';
  if (
    ['select', 'status'].includes(property.type) &&
    value &&
    typeof value === 'object' &&
    'name' in value &&
    typeof value.name === 'string'
  )
    return value.name || null;
  throw new Error('Unsupported or incomplete Notion value');
}

export async function syncDelta(
  db: DatabaseSync,
  client: RowClient,
  target: Target,
  config: Delta,
  output: string,
  dryRun: boolean,
  notion = createNotionApi(process.env.NOTION_MIGRATION_TOKEN),
  now = () => new Date()
) {
  assert(
    meta(db, 'verification'),
    'Run ZIP verify before syncing the existing destination.'
  );
  const databaseRow = db
    .prepare('SELECT * FROM nodes WHERE id=? AND created=1')
    .get(config.databaseId) as PlannedNode | undefined;
  assert(
    databaseRow,
    'The destination database is absent from the verified ZIP checkpoint.'
  );
  const database = attributes(databaseRow);
  assert(
    database.type === 'database',
    'Choose a database from the ZIP import.'
  );
  const sourceDatabaseId = archiveId(databaseRow.path);
  assert(
    sourceDatabaseId,
    'The ZIP database path does not contain a Notion database ID.'
  );
  const source = await notion.get('/data_sources/' + config.dataSourceId, {});
  assert(
    source.object === 'data_source' &&
      notionId(source.id ?? '') === config.dataSourceId &&
      notionId(source.parent?.database_id ?? '') === sourceDatabaseId,
    'The Notion data source does not own the ZIP database.'
  );
  const properties = Object.values(source.properties ?? {}) as NotionProperty[];
  const title = properties.find(({ type }) => type === 'title');
  assert(title, 'Notion data source has no title property.');
  const bindings = Object.entries(config.fields).map(([sourceId, name]) => {
    const fields = Object.values(database.fields).filter(
      (field) => field.name === name && field.type === 'text'
    );
    assert(
      fields.length === 1 &&
        properties.some(
          ({ id, type }) =>
            id === sourceId && id !== title.id && textSourceTypes.has(type)
        ),
      'Choose one existing ZIP text column for each declared Notion property.'
    );
    return { sourceId, targetId: fields[0]!.id, name };
  });
  const keys = bindings.map(({ targetId }) => targetId);
  assert(
    new Set(keys).size === keys.length,
    'A destination column can only be mapped once.'
  );
  const { maxWrites, ...binding } = config;
  const previous = meta<typeof binding>(db, 'delta-binding');
  if (previous)
    assert.deepEqual(
      previous,
      binding,
      'Use the same database, start time, and field mapping when resuming.'
    );

  const records = new Map<string, PlannedNode | null>();
  let rowsWithoutId = 0;
  for (const row of db
    .prepare(
      "SELECT * FROM nodes WHERE parent_id=? AND created=1 AND json_extract(attrs,'$.type')='record'"
    )
    .iterate(config.databaseId) as Iterable<PlannedNode>) {
    const sourceId = archiveId(row.path);
    if (!sourceId) rowsWithoutId++;
    else records.set(sourceId, records.has(sourceId) ? null : row);
  }

  const cursor = meta<string>(db, 'delta-cursor') ?? config.since;
  const through = now().toISOString();
  assert(cursor <= through, 'The sync start time is in the future.');
  const since = new Date(
    Math.max(Date.parse(config.since), Date.parse(cursor) - 60_000)
  ).toISOString();
  if (!dryRun && !previous) putMeta(db, 'delta-binding', binding);
  const totals = {
    updated: 0,
    unchanged: 0,
    wouldUpdate: 0,
    reconciled: 0,
    skipped: 0,
    conflicts: 0,
  };
  const differences: Difference[] = [];
  if (rowsWithoutId)
    differences.push({
      code: 'zip-row-without-notion-id',
      count: rowsWithoutId,
    });
  let examined = 0;
  let paused = false;
  let complete = false;
  let unconfirmed: Difference | undefined;
  try {
    for await (const value of notion.paginate(
      '/data_sources/' + config.dataSourceId + '/query',
      {
        query: true,
        params: {
          filter: {
            and: [
              {
                timestamp: 'last_edited_time',
                last_edited_time: { on_or_after: since },
              },
              {
                timestamp: 'last_edited_time',
                last_edited_time: { on_or_before: through },
              },
            ],
          },
          sorts: [{ timestamp: 'last_edited_time', direction: 'ascending' }],
        },
      }
    )) {
      const entry = value as NotionRow;
      const sourceId = notionId(entry.id);
      assert(
        entry.object === 'page' &&
          sourceId &&
          notionId(entry.parent?.data_source_id ?? '') === config.dataSourceId,
        'Notion returned a row outside the selected data source.'
      );
      const editedAt = new Date(entry.last_edited_time).toISOString();
      if (editedAt < since || editedAt > through) continue;
      examined++;
      const row = records.get(sourceId);
      const note = (code: string) =>
        differences.push({
          code,
          source: { id: sourceId },
          ...(row && { destination: { id: row.id } }),
        });
      if (!row || entry.archived || entry.in_trash) {
        note(
          entry.archived || entry.in_trash
            ? 'notion-row-removed'
            : records.has(sourceId)
              ? 'zip-row-id-ambiguous'
              : 'notion-row-without-destination'
        );
        totals.skipped++;
        continue;
      }
      const stateKey = 'delta-row-' + row.id;
      const imported = attributes(row);
      assert(
        imported.type === 'record' && imported.databaseId === config.databaseId
      );
      const state = meta<RowState>(db, stateKey) ?? {
        base: projectRecord(imported, keys),
      };
      if (!state.pending && state.editedAt && state.editedAt > editedAt) {
        totals.unchanged++;
        continue;
      }
      let next: RecordValues;
      try {
        const propertyById = new Map(
          Object.values(entry.properties).map((property) => [
            property.id,
            property,
          ])
        );
        const name = readText(propertyById.get(title.id)!);
        next = {
          name: name?.trim() || 'Untitled',
          fields: Object.fromEntries(
            bindings.map(({ sourceId, targetId }) => [
              targetId,
              readText(propertyById.get(sourceId)!),
            ])
          ),
        };
      } catch {
        note('notion-row-properties-incomplete');
        totals.conflicts++;
        continue;
      }
      const recordSaved = (base: RecordValues) => {
        if (!dryRun)
          putMeta(db, stateKey, { base, editedAt } satisfies RowState);
      };
      if (!state.pending && isDeepStrictEqual(next, state.base)) {
        recordSaved(state.base);
        totals.unchanged++;
        continue;
      }
      const current = await client.record(row.id);
      if (
        !current ||
        current.id !== row.id ||
        current.databaseId !== config.databaseId
      ) {
        note('destination-record-unavailable');
        totals.conflicts++;
        continue;
      }
      const actual = projectRecord(current, keys);
      if (isDeepStrictEqual(actual, state.pending)) totals.reconciled++;
      if (isDeepStrictEqual(next, actual)) {
        recordSaved(actual);
        totals.unchanged++;
        continue;
      }
      if (
        !isDeepStrictEqual(actual, state.base) &&
        !isDeepStrictEqual(actual, state.pending)
      ) {
        note('destination-record-changed');
        totals.conflicts++;
        continue;
      }
      if (totals.updated + totals.wouldUpdate >= maxWrites) {
        paused = true;
        break;
      }
      if (dryRun) {
        totals.wouldUpdate++;
        continue;
      }
      putMeta(db, stateKey, { base: actual, pending: next } satisfies RowState);
      unconfirmed = {
        code: 'record-write-unconfirmed',
        source: { id: sourceId },
        destination: { id: row.id },
      };
      if (
        !(await client.updateRecord(row.id, config.databaseId, actual, next))
      ) {
        unconfirmed = undefined;
        note('destination-record-changed');
        totals.conflicts++;
        continue;
      }
      const saved = await client.record(row.id);
      unconfirmed = undefined;
      if (
        !saved ||
        saved.id !== row.id ||
        saved.databaseId !== config.databaseId ||
        !isDeepStrictEqual(projectRecord(saved, keys), next)
      ) {
        note('record-readback-differed');
        totals.conflicts++;
        continue;
      }
      recordSaved(next);
      totals.updated++;
    }
    complete = !paused && totals.conflicts === 0;
    if (complete && !dryRun) putMeta(db, 'delta-cursor', through);
  } catch (error) {
    differences.push(unconfirmed ?? { code: 'sync-interrupted' });
    throw error;
  } finally {
    await writeMigrationReport(output, {
      mode: 'api',
      runner: 'bulk',
      phase: 'sync',
      status: complete ? (dryRun ? 'planned' : 'verified') : 'incomplete',
      source: { id: config.dataSourceId },
      destination: {
        workspaceId: target.workspaceId,
        parentId: target.parentId,
        rootId: config.databaseId,
      },
      counts: { pages: 0, databases: 1, records: examined },
      differences,
      sync: {
        ...totals,
        dryRun,
        paused,
        columns: bindings,
        since,
        through,
        cursor: complete && !dryRun ? through : cursor,
      },
    });
  }
  return {
    phase: 'sync',
    complete,
    paused,
    dryRun,
    examined,
    ...totals,
    resumeFrom: complete && !dryRun ? through : cursor,
  };
}
