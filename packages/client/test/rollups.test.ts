import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import type { IR } from '@tanstack/db';
import { Kysely, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, expect, it } from 'vitest';

import {
  computeRollup,
  getRollupKey,
  getRollupSource,
  rollupAggregations,
  sortRollups,
  type FieldAttributes,
} from '@colanode/core';

import type { WorkspaceDatabaseSchema } from '../src/databases/workspace';
import { RecordFieldValueCountQueryHandler } from '../src/handlers/queries/records/record-field-value-count';
import { fetchRankedRecords } from '../src/lib/ranked-records';
import { saveRecordResults } from '../src/lib/record-results';
import { fetchRollups, isAnyRollupChanging } from '../src/lib/rollups';
import type { RankedRecordsQueryInput } from '../src/queries/records/ranked-records';

type Row = Record<string, unknown>;

const num = (value: number) => ({ type: 'number', value });
const rel = (...value: string[]) => ({ type: 'string_array', value });
const rollup = (aggregation: string, settings: Row = {}) => ({
  id: aggregation,
  type: 'rollup',
  name: aggregation,
  index: 'b',
  relationFieldId: 'tasks',
  targetFieldId: 'hours',
  aggregation,
  ...settings,
});
const byId = (fields: { id: string }[]) =>
  Object.fromEntries(fields.map((field) => [field.id, field]));
const projectFields = byId([
  { id: 'tasks', type: 'relation', databaseId: 'taskDb' } as never,
  ...rollupAggregations.map((aggregation) => rollup(aggregation)),
  { id: 'group', type: 'select', options: {} } as never,
]) as Record<string, FieldAttributes>;

let sqlite: DatabaseSync;
let database: Kysely<WorkspaceDatabaseSchema>;
const statements: string[] = [];

const put = (
  id: string,
  type: string,
  parentId: string,
  attributes: Row,
  rootId = 'space'
) =>
  sqlite
    .prepare(
      `INSERT OR REPLACE INTO nodes VALUES (?,?,?,?,?,0,'1','1','2026-01-01','u',NULL,NULL)`
    )
    .run(
      id,
      type,
      parentId,
      rootId,
      JSON.stringify({ type, name: id, parentId, ...attributes })
    );
const putRecord = (id: string, databaseId: string, fields: Row) =>
  put(id, 'record', databaseId, { databaseId, fields });
const putTasks = (fields: Row, rootId?: string) =>
  put('taskDb', 'database', rootId ?? 'space', { fields }, rootId);

const numbers: Record<string, (number | undefined)[]> = {
  p1: [0.1, 0.2, undefined],
  p2: [-5],
  p3: [undefined],
  p4: [],
  p5: [],
};
/** As the server sends them. */
const results = Object.entries(numbers).map(([recordId, values]) => ({
  type: 'result' as const,
  rootId: 'space',
  recordId,
  data: Object.fromEntries(
    rollupAggregations.map((id) => [
      id,
      [
        getRollupKey(
          getRollupSource(projectFields[id] as never, projectFields)!
        ),
        computeRollup(id, values),
      ] as [string, number | null],
    ])
  ),
}));
const progress = (nodeRevision: string, tombstoneRevision = '0') => ({
  type: 'progress' as const,
  rootId: 'space',
  nodeRevision,
  tombstoneRevision,
});

beforeEach(async () => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE nodes (id TEXT PRIMARY KEY, type TEXT, parent_id TEXT, root_id TEXT,
      attributes TEXT, has_document INTEGER, local_revision TEXT, server_revision TEXT,
      created_at TEXT, created_by TEXT, updated_at TEXT, updated_by TEXT);
    CREATE INDEX ix ON nodes(type,json_extract(attributes,'$.databaseId'));
    CREATE INDEX nodes_parent_id_type_index ON nodes(parent_id,type);
    CREATE TABLE node_updates (id TEXT PRIMARY KEY, node_id TEXT);
    CREATE TABLE tombstones (id TEXT PRIMARY KEY, data TEXT, deleted_at TEXT);
    CREATE TABLE cursors (key TEXT PRIMARY KEY, value INTEGER);
    CREATE TABLE record_results (record_id TEXT PRIMARY KEY, root_id TEXT, data TEXT);
    CREATE TABLE result_progress (root_id TEXT PRIMARY KEY, node_revision TEXT, tombstone_revision TEXT);
    CREATE TABLE documents (id TEXT PRIMARY KEY, created_at TEXT, created_by TEXT, updated_at TEXT, updated_by TEXT);
    CREATE TABLE record_activity (id TEXT PRIMARY KEY, updated_at TEXT, updated_by TEXT);
  `);
  database = new Kysely<WorkspaceDatabaseSchema>({
    dialect: new SqliteDialect({
      database: {
        prepare: (text: string) => {
          statements.push(text);
          const statement = sqlite.prepare(text);
          return {
            reader: statement.columns().length > 0,
            all: (values: readonly unknown[]) =>
              statement.all(...(values as SQLInputValue[])),
            run: (values: readonly unknown[]) =>
              statement.run(...(values as SQLInputValue[])),
            iterate: (values: readonly unknown[]) =>
              statement.iterate(...(values as SQLInputValue[])),
          } as never;
        },
        close: () => sqlite.close(),
      },
    }),
  });
  put('projectDb', 'database', 'space', { fields: projectFields });
  putTasks(byId([{ id: 'hours', type: 'number' } as never]));
  putRecord('t1', 'taskDb', { hours: num(0.1) });
  putRecord('t2', 'taskDb', { hours: num(0.2) });
  putRecord('t3', 'taskDb', {});
  putRecord('t4', 'taskDb', { hours: num(-5) });
  putRecord('stranger', 'otherDb', { hours: num(1000) });
  putRecord('p1', 'projectDb', { tasks: rel('t1', 't2', 't3', 't1') });
  putRecord('p2', 'projectDb', { tasks: rel('t4', 'missing', 'stranger') });
  putRecord('p3', 'projectDb', { tasks: rel('t3') });
  putRecord('p4', 'projectDb', {});
  // Left from when the column held text.
  putRecord('p5', 'projectDb', { tasks: { type: 'string', value: 'plain' } });
  await saveRecordResults(database, [...results, progress('1')]);
});
afterEach(() => database.destroy());

const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
const read = async () => fetchRollups(database, 'projectDb', ids, undefined);
const ranked = async (input: Partial<RankedRecordsQueryInput>) => {
  const rows = await fetchRankedRecords(
    database,
    {
      type: 'record.ranked.list',
      userId: 'u',
      databaseId: 'projectDb',
      fields: Object.values(projectFields),
      predicate: all,
      sorts: [],
      limit: 100,
      ...input,
    } as RankedRecordsQueryInput,
    undefined
  );
  return rows.map((row) => row.id);
};
const sort = (fieldId: string, direction = 'asc') =>
  ({ id: 's', fieldId, direction }) as never;
type Expression = IR.BasicExpression<boolean>;
const fn = (name: string, ...args: unknown[]) =>
  ({ type: 'func', name, args }) as Expression;
const val = (value: unknown) => ({ type: 'val', value });
const all = fn('eq', val(1), val(1));
const ref = (fieldId: string) => ({
  type: 'ref',
  path: ['nodes', 'fields', fieldId, 'value'],
});
const filter = (fieldId: string, operator: string, value?: number) =>
  ({ id: 'f', type: 'field', fieldId, operator, value }) as never;

const calculating = async () =>
  Object.entries((await read()).values).flatMap(([id, cells]) =>
    cells.sum?.isCalculating ? [id] : []
  );
const isPending = () =>
  isAnyRollupChanging(database, 'projectDb', ['sum'], undefined);

it('shows what the server calculated', async () => {
  const { values, unavailable } = await read();
  expect(unavailable).toEqual([]);
  expect(values.p1!.sum).toEqual({ value: 0.3, isCalculating: false });
  expect(values.p4!.max).toEqual({ value: null, isCalculating: false });
  expect(await calculating()).toEqual([]);
  expect(await isPending()).toBe(false);
});

it('marks the rows that a change on this device reaches, and no others', async () => {
  sqlite.exec(`INSERT INTO node_updates VALUES ('u1', 't1')`);
  expect(await calculating()).toEqual(['p1']);
  expect((await read()).values.p1!.sum).toEqual({
    value: 0.3,
    isCalculating: true,
  });
  expect(await isPending()).toBe(true);

  // The server has the change, and has not worked it in.
  sqlite.exec(`DELETE FROM node_updates`);
  sqlite.exec(`UPDATE nodes SET server_revision = '12' WHERE id = 't1'`);
  expect(await calculating()).toEqual(['p1']);
  expect(await isPending()).toBe(true);
  await saveRecordResults(database, [progress('12')]);
  expect(await calculating()).toEqual([]);
  expect(await isPending()).toBe(false);
});

it('marks rows that name a deleted row', async () => {
  sqlite.exec(`DELETE FROM nodes WHERE id = 't4'`);
  sqlite.exec(
    `INSERT INTO tombstones VALUES ('t4', '{"parent_id":"taskDb"}', '')`
  );
  expect(await calculating()).toEqual(['p2']);
  expect(await isPending()).toBe(true);
  // The server confirms it, and the results come later.
  sqlite.exec(`DELETE FROM tombstones`);
  sqlite.exec(`INSERT INTO cursors VALUES ('space.node.tombstones', 5)`);
  expect(await calculating()).toEqual(['p2']);
  expect(await isPending()).toBe(true);
  await saveRecordResults(database, [progress('1', '5')]);
  expect(await calculating()).toEqual([]);
  expect(await isPending()).toBe(false);
});

it('does not show a result of other settings as one of these', async () => {
  put('projectDb', 'database', 'space', {
    fields: { ...projectFields, sum: rollup('max', { id: 'sum' }) },
  });
  expect((await read()).values.p1!.sum).toEqual({
    value: null,
    isCalculating: true,
  });
  expect(await isPending()).toBe(true);
});

it('says nothing about a database in another space, or one that is gone', async () => {
  putTasks(byId([{ id: 'hours', type: 'number' } as never]), 'elsewhere');
  const other = await read();
  expect(other.values.p1).toBeUndefined();
  expect(other.unavailable).toHaveLength(rollupAggregations.length);
  // A saved filter must not find the rows either.
  expect(await ranked({ predicate: fn('gt', ref('count'), val(0)) })).toEqual(
    []
  );

  sqlite.exec(`DELETE FROM nodes WHERE id = 'taskDb'`);
  sqlite.exec(
    `INSERT INTO tombstones VALUES ('taskDb', '{"parent_id":"space"}', '')`
  );
  expect((await read()).values.p1).toBeUndefined();
});

it('shows results over a database that is not on this device', async () => {
  // As in a new browser, when it is inside something archived.
  sqlite.exec(`DELETE FROM nodes WHERE id = 'taskDb' OR parent_id = 'taskDb'`);
  const { values, unavailable } = await read();
  expect(unavailable).toEqual([]);
  expect(values.p1!.sum).toEqual({ value: 0.3, isCalculating: false });
  expect(await calculating()).toEqual([]);
  expect(await isPending()).toBe(false);
  expect(await ranked({ predicate: fn('eq', ref('sum'), val(0.3)) })).toEqual([
    'p1',
  ]);

  // The server stops sending results once it cannot work them out.
  await saveRecordResults(
    database,
    results.map((result) => ({ ...result, data: {} }))
  );
  expect((await read()).unavailable).toHaveLength(rollupAggregations.length);
});

it('filters and sorts all rows by a result', async () => {
  expect(await ranked({ predicate: fn('eq', ref('sum'), val(0.3)) })).toEqual([
    'p1',
  ]);
  expect(await ranked({ predicate: fn('lt', ref('sum'), val(0)) })).toEqual([
    'p2',
  ]);
  expect(await ranked({ predicate: fn('isNull', ref('average')) })).toEqual([
    'p3',
    'p4',
    'p5',
  ]);
  const order = await ranked({ sorts: [sort('sum', 'desc')] });
  expect(order[0]).toBe('p1');
  expect(order.at(-1)).toBe('p2');
  expect(await ranked({ sorts: [sort('sum', 'desc')], limit: 1 })).toEqual([
    'p1',
  ]);
  // A name needs the comparator, which reads the results another way.
  expect(
    await ranked({ sorts: [sort('count'), sort('name', 'desc')] })
  ).toEqual(['p5', 'p4', 'p3', 'p2', 'p1']);
});

it('counts groups with a filter on a result', async () => {
  const handler = new RecordFieldValueCountQueryHandler({} as never);
  Object.assign(handler, {
    getWorkspace: () => ({ database, userId: 'u' }),
  });
  const result = await handler.handleQuery({
    type: 'record.field.value.count',
    userId: 'u',
    databaseId: 'projectDb',
    fieldId: 'group',
    filters: [filter('count', 'is_greater_than', 0)],
  } as never);
  expect(JSON.stringify(result)).toContain('3');
});

it('returns rows without the results, which are not theirs to save', async () => {
  const [row] = await fetchRankedRecords(
    database,
    {
      type: 'record.ranked.list',
      userId: 'u',
      databaseId: 'projectDb',
      fields: Object.values(projectFields),
      predicate: all,
      sorts: [sort('sum', 'desc')],
      limit: 1,
    } as unknown as RankedRecordsQueryInput,
    undefined
  );
  expect(Object.keys((row as unknown as { fields: Row }).fields)).toEqual([
    'tasks',
  ]);
});

it('filters and sorts all rows by a formula of any type', async () => {
  const formulas = Object.fromEntries(
    ['number', 'text', 'date', 'boolean'].map((resultType) => [
      resultType,
      {
        id: resultType,
        type: 'rollup',
        name: resultType,
        index: 'c',
        expression: '[sum] + 1',
        resultType,
      },
    ])
  ) as unknown as Record<string, FieldAttributes>;
  const fields = { ...projectFields, ...formulas };
  put('projectDb', 'database', 'space', { fields });
  const { sources } = sortRollups({ rootId: 'space', fields }, () => ({
    type: 'database',
    rootId: 'space',
    fields: byId([{ id: 'hours', type: 'number' } as never]) as never,
  }));
  const values = {
    p1: [2, 'äpple', '2026-02-01', true],
    p2: [10, 'Zebra', '2025-12-31', false],
    p3: [null, null, null, null],
    p4: Array(4).fill({ error: 'zero' }),
  } as Record<string, unknown[]>;
  await saveRecordResults(
    database,
    Object.entries(values).map(([recordId, row]) => ({
      type: 'result' as const,
      rootId: 'space',
      recordId,
      data: Object.fromEntries(
        Object.keys(formulas).map((id, index) => [
          id,
          [sources.get(id)!.key, row[index]] as never,
        ])
      ),
    }))
  );
  const show = (input: Partial<RankedRecordsQueryInput>) =>
    ranked({ fields: Object.values(fields), ...input });

  expect((await read()).values.p4!.text).toEqual({
    value: { error: 'zero' },
    isCalculating: false,
  });
  expect(await show({ predicate: fn('gt', ref('number'), val(3)) })).toEqual([
    'p2',
  ]);
  expect(
    await show({ predicate: fn('eq', ref('boolean'), val(true)) })
  ).toEqual(['p1']);
  expect(
    await show({ predicate: fn('lt', ref('date'), val('2026-01-01')) })
  ).toEqual(['p2']);
  // SQLite does not fold these letters, so this goes through the comparator.
  expect(
    await show({ predicate: fn('ilike', ref('text'), val('ÄPP%')) })
  ).toEqual(['p1']);
  // An error is no value: it is found among the empty ones, p5 without a result.
  expect(await show({ predicate: fn('isNull', ref('text')) })).toEqual([
    'p3',
    'p4',
    'p5',
  ]);
  for (const id of ['number', 'date'])
    expect(await show({ sorts: [sort(id, 'desc')] })).toEqual([
      'p3',
      'p4',
      'p5',
      ...(id === 'number' ? ['p2', 'p1'] : ['p1', 'p2']),
    ]);
  expect((await show({ sorts: [sort('text')] })).slice(3)).toEqual([
    'p1',
    'p2',
  ]);
  expect(
    (await show({ sorts: [sort('boolean'), sort('name', 'desc')] })).slice(3)
  ).toEqual(['p2', 'p1']);

  const count = async (fieldId: string, operator: string, value?: unknown) => {
    const handler = new RecordFieldValueCountQueryHandler({} as never);
    Object.assign(handler, {
      getWorkspace: () => ({ database, userId: 'u' }),
    });
    const result = await handler.handleQuery({
      type: 'record.field.value.count',
      userId: 'u',
      databaseId: 'projectDb',
      fieldId: 'group',
      filters: [filter(fieldId, operator, value as never)],
    } as never);
    return (JSON.stringify(result).match(/"count":(\d+)/) ??
      JSON.stringify(result).match(/(\d+)/))![1];
  };
  expect(await count('text', 'contains', 'ebr')).toBe('1');
  expect(await count('date', 'is_on_or_after', '2026-01-01')).toBe('1');
  expect(await count('boolean', 'is_false')).toBe('4');
  expect(await count('number', 'is_not_empty')).toBe('2');

  // The rollup behind them stands for a change to a related row.
  sqlite.exec(`INSERT INTO node_updates VALUES ('u1', 't1')`);
  expect((await read()).values.p1!.number!.isCalculating).toBe(true);
  expect((await read()).values.p2!.number!.isCalculating).toBe(false);
  expect(
    await isAnyRollupChanging(database, 'projectDb', ['number'], undefined)
  ).toBe(true);
});
