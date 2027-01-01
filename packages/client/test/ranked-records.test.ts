import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import type { IR } from '@tanstack/db';
import { Kysely, SqliteDialect } from 'kysely';
import { expect, it } from 'vitest';

import type { FieldAttributes } from '@colanode/core';

import type { WorkspaceDatabaseSchema } from '../src/databases/workspace';
import { RecordFieldValueCountQueryHandler } from '../src/handlers/queries/records/record-field-value-count';
import { mapNode } from '../src/lib/mappers';
import {
  fetchMatchingRecords,
  fetchRankedRecords,
} from '../src/lib/ranked-records';
import { buildRecordComparator } from '../src/lib/record-sorting';
import type { RankedRecordsQueryInput } from '../src/queries/records/ranked-records';

const opts = {
  z: { id: 'z', name: 'First', index: 'a0', color: 'gray' },
  a: { id: 'a', name: 'Second', index: 'a1', color: 'gray' },
  "x'quote": { id: "x'quote", name: 'Third', index: 'a2', color: 'gray' },
};
const fields = [
  { id: 'status', type: 'select', index: 'a0', name: 'Status', options: opts },
  {
    id: 'tags',
    type: 'multi_select',
    index: 'a1',
    name: 'Tags',
    options: opts,
  },
  { id: 'done', type: 'boolean', index: 'a2', name: 'Done' },
] as FieldAttributes[];
const val = (value: unknown) => ({ type: 'val', value }) as IR.BasicExpression;
const ref = (...path: string[]) =>
  ({ type: 'ref', path: ['nodes', ...path] }) as IR.BasicExpression;
const fn = (name: string, ...args: IR.BasicExpression[]) =>
  ({ type: 'func', name, args }) as IR.BasicExpression<boolean>;
const all = fn('eq', val(1), val(1));

function fixture(count: number) {
  const sqlite = new DatabaseSync(':memory:');
  const readSizes: number[] = [];
  const statements: { text: string; parameters: unknown[] }[] = [];
  sqlite.exec(`
    CREATE TABLE nodes (id TEXT PRIMARY KEY, type TEXT, parent_id TEXT, root_id TEXT,
      attributes TEXT, has_document INTEGER, local_revision TEXT, server_revision TEXT,
      created_at TEXT, created_by TEXT, updated_at TEXT, updated_by TEXT);
    CREATE INDEX ix ON nodes(type,json_extract(attributes,'$.databaseId'));
    CREATE TABLE documents (id TEXT PRIMARY KEY, created_at TEXT, created_by TEXT, updated_at TEXT, updated_by TEXT);
    CREATE TABLE record_activity (id TEXT PRIMARY KEY, updated_at TEXT, updated_by TEXT);
  `);
  const insert = sqlite.prepare(
    `INSERT INTO nodes VALUES (?, 'record','db','space',?,0,'1','1','2026-01-01','u',NULL,NULL)`
  );
  const source = [];
  for (let i = 0; i < count; i++) {
    const id = 'row-' + String(i).padStart(6, '0');
    const name =
      ['Zulu', 'alpha', 'Ægir', 'Äpfel', 'あ', 'Ωmega'][i % 6]! + ' ' + id;
    const status = ['a', 'z', "x'quote", 'obsolete', undefined][i % 5];
    const tags = [['a', 'z'], ['z', 'a'], ["x'quote"], [], ['obsolete']][
      i % 5
    ]!;
    const attributes = {
      type: 'record',
      name,
      parentId: 'db',
      databaseId: 'db',
      fields: {
        ...(status && { status: { type: 'string', value: status } }),
        tags: { type: 'string_array', value: tags },
        ...(i % 3 === 0
          ? { done: { type: 'boolean', value: true } }
          : i % 3 === 1
            ? { done: { type: 'boolean', value: false } }
            : {}),
      },
    };
    const row = {
      id,
      root_id: 'space',
      parent_id: 'db',
      type: 'record',
      attributes: JSON.stringify(attributes),
      has_document: 0,
      created_at: '2026-01-01',
      created_by: 'u',
      updated_at: null,
      updated_by: null,
      local_revision: '1',
      server_revision: '1',
    };
    source.push(mapNode(row as Parameters<typeof mapNode>[0]));
    insert.run(id, JSON.stringify(attributes));
  }
  // Keep a different source DB out of the ranked view.
  insert.run(
    'other',
    JSON.stringify({
      type: 'record',
      name: 'Other',
      parentId: 'other-db',
      databaseId: 'other-db',
      fields: { status: { type: 'string', value: 'z' } },
    })
  );
  const dialect = new SqliteDialect({
    database: {
      close: () => sqlite.close(),
      prepare(text: string) {
        const statement = sqlite.prepare(text);
        return {
          reader: statement.columns().length > 0,
          all(parameters: unknown[]) {
            // better-sqlite3 rejects boolean bindings on the desktop.
            expect(
              parameters.every((parameter) => typeof parameter !== 'boolean')
            ).toBe(true);
            const rows = statement.all(...(parameters as SQLInputValue[]));
            readSizes.push(rows.length);
            statements.push({ text, parameters });
            return rows;
          },
          run(parameters: unknown[]) {
            return statement.run(...(parameters as SQLInputValue[]));
          },
          iterate(parameters: unknown[]) {
            return statement.iterate(...(parameters as SQLInputValue[]));
          },
        };
      },
    },
  });
  const database = new Kysely<WorkspaceDatabaseSchema>({ dialect });
  return { database, source, readSizes, statements, sqlite };
}

const request = (
  sorts: RankedRecordsQueryInput['sorts'],
  limit: number,
  predicate = all
): RankedRecordsQueryInput => ({
  type: 'record.ranked.list',
  userId: 'user',
  databaseId: 'db',
  predicate,
  sorts,
  fields,
  limit,
});
const ids = (records: { id: string }[]) => records.map((row) => row.id);

it('uses SQLite rank order and returns only the requested prefix of a large database', async () => {
  const f = fixture(12035);
  try {
    const input = request(
      [{ id: 'status', fieldId: 'status', direction: 'asc' }],
      11
    );
    const expected = [...f.source]
      .filter((row) => row.type === 'record')
      .sort(
        buildRecordComparator(
          input.sorts,
          Object.fromEntries(fields.map((field) => [field.id, field]))
        )
      );
    for (const limit of [11, 21, 41]) {
      expect(
        ids(await fetchRankedRecords(f.database, { ...input, limit }, true))
      ).toEqual(ids(expected.slice(0, limit)));
    }
    expect(f.readSizes).toEqual([11, 21, 41]);
    expect(await fetchRankedRecords(f.database, input, true, true)).toEqual(
      ids(expected)
    );
    expect(
      f.statements.every((statement) => !statement.text.includes("x'quote"))
    ).toBe(true);
    expect(
      f.statements[0]!.parameters.some((value) =>
        String(value).includes("x'quote")
      )
    ).toBe(true);
  } finally {
    await f.database.destroy();
  }
});

it('retains multi-select first-tag order, tie breaks and final partial page', async () => {
  const f = fixture(35);
  try {
    const input = request(
      [{ id: 'tags', fieldId: 'tags', direction: 'desc' }],
      11
    );
    const expected = [...f.source]
      .filter((row) => row.type === 'record')
      .sort(
        buildRecordComparator(
          input.sorts,
          Object.fromEntries(fields.map((field) => [field.id, field]))
        )
      );
    for (const limit of [11, 21, 31, 41]) {
      expect(
        ids(await fetchRankedRecords(f.database, { ...input, limit }, true))
      ).toEqual(ids(expected.slice(0, limit)));
    }
    expect(f.readSizes).toEqual([11, 21, 31, 35]);
    const changed = fields.map((field) =>
      field.type === 'multi_select'
        ? { ...field, options: { ...opts, a: { ...opts.a, index: 'Zz' } } }
        : field
    );
    const changedResult = await fetchRankedRecords(
      f.database,
      { ...input, fields: changed, limit: 11 },
      true
    );
    expect(ids(changedResult)).not.toEqual(ids(expected.slice(0, 11)));
  } finally {
    await f.database.destroy();
  }
});

it('combines select ranking with a compound OR, array membership and locale secondary key', async () => {
  const f = fixture(1002);
  try {
    const predicate = fn(
      'and',
      fn(
        'or',
        fn('eq', ref('fields', 'done', 'value'), val(false)),
        fn(
          'or',
          fn('isUndefined', ref('fields', 'done', 'value')),
          fn('isNull', ref('fields', 'done', 'value'))
        )
      ),
      fn(
        'in',
        val('z'),
        fn('coalesce', ref('fields', 'tags', 'value'), val([]))
      )
    );
    const input = request(
      [
        { id: 'status', fieldId: 'status', direction: 'asc' },
        { id: 'name', fieldId: 'name', direction: 'desc' },
      ],
      21,
      predicate
    );
    const expected = f.source
      .filter(
        (row) =>
          row.type === 'record' &&
          row.fields.done?.value !== true &&
          Array.isArray(row.fields.tags?.value) &&
          row.fields.tags.value.includes('z')
      )
      .sort(
        buildRecordComparator(
          input.sorts,
          Object.fromEntries(fields.map((field) => [field.id, field]))
        )
      );
    expect(ids(await fetchRankedRecords(f.database, input, true))).toEqual(
      ids(expected.slice(0, 21))
    );
    expect(f.readSizes.every((size) => size <= 256)).toBe(true);
  } finally {
    await f.database.destroy();
  }
});

it('uses numeric boolean SQLite bindings and safely filters fields with old scalar values', async () => {
  const f = fixture(35);
  try {
    const sort = [
      { id: 'status', fieldId: 'status', direction: 'asc' as const },
    ];
    const booleanRequest = request(
      sort,
      41,
      fn('eq', ref('fields', 'done', 'value'), val(false))
    );
    const actual = await fetchRankedRecords(f.database, booleanRequest, true);
    expect(actual).toHaveLength(12);
    expect(actual.every((row) => row.fields.done?.value === false)).toBe(true);
    expect(f.readSizes).toEqual([12]);

    f.sqlite
      .prepare(
        `UPDATE nodes SET attributes = json_set(attributes, '$.fields.tags', json(?)) WHERE id = ?`
      )
      .run(
        JSON.stringify({ type: 'string', value: 'old scalar' }),
        'row-000000'
      );
    const tags = fn('coalesce', ref('fields', 'tags', 'value'), val([]));
    const contains = await fetchRankedRecords(
      f.database,
      request(sort, 41, fn('in', val('z'), tags)),
      true
    );
    expect(ids(contains)).not.toContain('row-000000');
    expect(contains).toHaveLength(13);
    const nonempty = await fetchRankedRecords(
      f.database,
      request(sort, 41, fn('gt', fn('length', tags), val(0))),
      true
    );
    expect(ids(nonempty)).toContain('row-000000');
  } finally {
    await f.database.destroy();
  }
});

it('keeps Unicode pattern matching exact in bounded worker batches', async () => {
  const f = fixture(1002);
  try {
    const input = request(
      [{ id: 'status', fieldId: 'status', direction: 'asc' }],
      41,
      fn('ilike', ref('name'), val('%äpfel%'))
    );
    const expected = f.source
      .filter(
        (row) =>
          row.type === 'record' && row.name?.toLowerCase().includes('äpfel')
      )
      .sort(
        buildRecordComparator(
          input.sorts,
          Object.fromEntries(fields.map((field) => [field.id, field]))
        )
      );
    expect(ids(await fetchRankedRecords(f.database, input, true))).toEqual(
      ids(expected.slice(0, 41))
    );
    expect(f.readSizes.every((size) => size <= 256)).toBe(true);
  } finally {
    await f.database.destroy();
  }
});

it('searches all local names before limiting, including saved order and OR filters', async () => {
  const f = fixture(12035);
  try {
    const search = (
      keyword: string,
      limit = 11,
      extra: Partial<RankedRecordsQueryInput> = {}
    ) =>
      fetchRankedRecords(
        f.database,
        { ...request([], limit), keyword, ...extra },
        true
      );
    const matches = f.source.filter(
      (row) => row.type === 'record' && row.name?.includes('alpha')
    );
    for (const limit of [11, 21, 41]) {
      expect(ids(await search('LPHa', limit))).toEqual(
        ids(matches.slice(0, limit))
      );
    }
    expect(f.readSizes).toEqual([11, 21, 41]);

    expect(ids(await search('あ row-012034'))).toEqual(['row-012034']);
    expect(await search('Other')).toEqual([]);
    expect(await search('%_')).toEqual([]);
    const manualOrder = ['row-012034', 'row-000004'];
    expect(ids(await search('あ', 2, { manualOrder }))).toEqual(manualOrder);
    const predicate = fn(
      'or',
      fn('eq', ref('id'), val('row-012034')),
      fn('eq', ref('id'), val('row-000001'))
    );
    expect(ids(await search('あ', 11, { predicate }))).toEqual(['row-012034']);
  } finally {
    await f.database.destroy();
  }
}, 30000);

it('keeps board counts scoped to the same database, record allowlist and literal name', async () => {
  const f = fixture(200);
  try {
    f.sqlite
      .prepare(
        "INSERT INTO nodes(id,type,parent_id,attributes) VALUES('db','database','space',?)"
      )
      .run(JSON.stringify({ type: 'database', fields: { status: fields[0] } }));
    const handler = new RecordFieldValueCountQueryHandler({
      getWorkspace: () => ({
        database: f.database,
        chatEnabled: true,
        userId: 'user',
      }),
    } as unknown as ConstructorParameters<
      typeof RecordFieldValueCountQueryHandler
    >[0]);
    const count = (keyword: string) =>
      handler.handleQuery({
        type: 'record.field.value.count',
        userId: 'user',
        databaseId: 'db',
        filters: [],
        fieldId: 'status',
        recordIds: ['row-000001', 'row-000007', 'row-000000', 'other'],
        keyword,
      });
    expect((await count('ALPH')).values).toEqual([
      { value: "x'quote", count: 1 },
      { value: 'z', count: 1 },
    ]);
    expect((await count('Other')).values).toEqual([]);
    expect((await count('%')).values).toEqual([]);
  } finally {
    await f.database.destroy();
  }
});

it('names every row a view matches, and no other', async () => {
  const f = fixture(1000);
  try {
    const all = await fetchRankedRecords(f.database, request([], 5000), true);
    const byId = new Map(all.map((row) => [row.id, row]));
    // One that SQLite answers by itself, and one that reads each row.
    const filters = [
      fn('eq', ref('fields', 'status', 'value'), val('z')),
      fn('ilike', ref('name'), val('%ÆGIR%')),
    ];
    for (const predicate of filters) {
      const expected = await fetchRankedRecords(
        f.database,
        request([], 5000, predicate),
        true
      );
      expect(expected.length).toBeGreaterThan(100);
      const found = await fetchMatchingRecords(
        f.database,
        { userId: 'user', databaseId: 'db', fields, predicate },
        true
      );
      expect(found).toEqual(
        expected.map(({ id }) => ({
          id,
          name: byId.get(id)!.name,
          createdBy: 'u',
        }))
      );
    }
    const searched = await fetchMatchingRecords(
      f.database,
      {
        userId: 'user',
        databaseId: 'db',
        fields,
        predicate: filters[0]!,
        keyword: 'ALPHA',
      },
      true
    );
    expect(searched.length).toBeGreaterThan(0);
    expect(searched.every(({ name }) => name.startsWith('alpha'))).toBe(true);
  } finally {
    await f.database.destroy();
  }
});
