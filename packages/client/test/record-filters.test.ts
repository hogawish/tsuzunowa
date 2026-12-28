import { DatabaseSync, SQLInputValue } from 'node:sqlite';

import { Kysely, sql, SqliteDialect } from 'kysely';
import { describe, expect, it } from 'vitest';

import { DatabaseViewFilterAttributes, FieldAttributes } from '@colanode/core';

import { convertExistingView } from '../../notion-migration/src/database.mjs';
import { buildFiltersQuery } from '../src/lib/records';

it('executes the imported mixed-field OR with its real option bindings', () => {
  const properties = Object.fromEntries(
    ['status', 'priority'].map((key) => [
      key,
      {
        id: key,
        name: key === 'status' ? 'Status' : 'Priority',
        type: 'select',
        select: {
          options:
            key === 'status'
              ? [
                  { id: 'done', name: 'Done' },
                  { id: 'todo', name: 'Todo' },
                ]
              : [
                  { id: 'high', name: 'High' },
                  { id: 'low', name: 'Low' },
                ],
        },
      },
    ])
  );
  const converted = convertExistingView(
    'database',
    {
      id: 'source-view',
      type: 'table',
      filter: {
        or: [
          { property: 'status', select: { equals: 'Done' } },
          { property: 'priority', select: { equals: 'High' } },
        ],
      },
    },
    properties,
    fields
  );
  expect(converted.details).toEqual([]);
  const filters = Object.values(converted.settings?.filters ?? {});
  expect(select(filters)).toEqual(['record-a', 'record-b']);
  expect(
    select([
      ...filters,
      fieldFilter('outside', 'f-priority', 'is_in', ['o-low']),
    ])
  ).toEqual(['record-a']);
});

const fields: Record<string, FieldAttributes> = {
  'f-status': {
    id: 'f-status',
    type: 'select',
    name: 'Status',
    index: 'a',
    options: {
      'o-done': { id: 'o-done', name: 'Done', color: 'gray', index: 'a' },
      'o-todo': { id: 'o-todo', name: 'Todo', color: 'gray', index: 'b' },
    },
  },
  'f-priority': {
    id: 'f-priority',
    type: 'select',
    name: 'Priority',
    index: 'b',
    options: {
      'o-high': { id: 'o-high', name: 'High', color: 'gray', index: 'a' },
      'o-low': { id: 'o-low', name: 'Low', color: 'gray', index: 'b' },
    },
  },
  'f-tags': {
    id: 'f-tags',
    type: 'multi_select',
    name: 'Tags',
    index: 'c',
  },
  // The builder has no translation for file fields, so a filter on this field
  // is the untranslatable branch in the tests below.
  'f-file': {
    id: 'f-file',
    type: 'file',
    name: 'File',
    index: 'd',
  },
  'f-note': { id: 'f-note', type: 'text', name: 'Note', index: 'e' },
  'f-optional': {
    id: 'f-optional',
    type: 'select',
    name: 'Optional',
    index: 'f',
  },
};

// record-a: status Done, priority Low, no tags value at all
// record-b: status Todo, priority High, one tag
// record-c: status Todo, priority Low, empty tag list
const records = [
  ['record-a', { 'f-status': 'o-done', 'f-priority': 'o-low' }, undefined],
  ['record-b', { 'f-status': 'o-todo', 'f-priority': 'o-high' }, ['t-1']],
  ['record-c', { 'f-status': 'o-todo', 'f-priority': 'o-low' }, []],
] as const;

const fieldFilter = (
  id: string,
  fieldId: string,
  operator: string,
  value?: string | string[]
): DatabaseViewFilterAttributes => ({
  id,
  type: 'field',
  fieldId,
  operator,
  value: value ?? null,
});

const select = (filters: DatabaseViewFilterAttributes[]): string[] => {
  const db = new DatabaseSync(':memory:');
  const compiler = new Kysely({
    dialect: new SqliteDialect({ database: db as never }),
  });
  try {
    db.exec(
      'CREATE TABLE nodes(id, type, parent_id, attributes, created_by, updated_by, created_at, updated_at);'
    );
    const insert = db.prepare('INSERT INTO nodes VALUES(?,?,?,?,?,?,?,?)');
    for (const [id, values, tags] of records) {
      const attributeFields: Record<string, unknown> = {};
      for (const [fieldId, value] of Object.entries(values)) {
        attributeFields[fieldId] = { type: 'select', value };
      }
      if (tags !== undefined) {
        attributeFields['f-tags'] = { type: 'multi_select', value: tags };
      }
      if (id !== 'record-a') {
        attributeFields['f-note'] = {
          type: 'text',
          value: id === 'record-b' ? 'hello' : 'other',
        };
        attributeFields['f-optional'] = {
          type: 'string',
          value: id === 'record-b' ? 'red' : 'blue',
        };
      }
      insert.run(
        id,
        'record',
        'db-1',
        JSON.stringify({ type: 'record', name: id, fields: attributeFields }),
        'user-1',
        'user-1',
        '2025-01-01T00:00:00.000Z',
        '2025-01-01T00:00:00.000Z'
      );
    }

    const filterQuery = buildFiltersQuery(filters, fields, 'user-1');
    const compiled =
      sql`SELECT id FROM nodes n WHERE n.parent_id = 'db-1' ${filterQuery} ORDER BY id`.compile(
        compiler
      );
    const rows = db
      .prepare(compiled.sql)
      .all(...(compiled.parameters as SQLInputValue[])) as Array<{
      id: string;
    }>;

    return rows.map((row) => row.id);
  } finally {
    db.close();
  }
};

describe('database view group filters', () => {
  it('excludes missing scalar values under negation, but includes missing arrays', () => {
    expect(
      select([fieldFilter('f-1', 'f-note', 'is_not_equal_to', 'hello')])
    ).toEqual(['record-c']);
    expect(
      select([fieldFilter('f-1', 'f-note', 'does_not_contain', 'hello')])
    ).toEqual(['record-c']);
    expect(
      select([fieldFilter('f-1', 'f-optional', 'is_not_in', ['red'])])
    ).toEqual(['record-c']);
    expect(
      select([fieldFilter('f-1', 'f-tags', 'is_not_in', ['t-1'])])
    ).toEqual(['record-a', 'record-c']);
  });
  it('binds quotes in names and select values instead of interpreting them as SQL', () => {
    expect(
      select([fieldFilter('f-1', 'name', 'is_equal_to', "x' OR 1=1 --")])
    ).toEqual([]);
    expect(
      select([fieldFilter('f-1', 'f-status', 'is_in', ["x') OR 1=1 --"])])
    ).toEqual([]);
  });

  it('finds the rows whose original was not converted', () => {
    fields['f-new'] = {
      id: 'f-new',
      type: 'number',
      name: 'New',
      index: 'g',
      previous: [
        { id: 'f-tags', type: 'multi_select' },
        { id: 'f-none', type: 'text' },
      ],
    };
    // An empty list is nothing to convert.
    expect(select([fieldFilter('f-1', 'f-new', 'is_not_converted')])).toEqual([
      'record-b',
    ]);
    fields['f-status'] = { ...fields['f-status']!, previous: [] } as never;
    expect(
      select([fieldFilter('f-1', 'f-status', 'is_not_converted')])
    ).toHaveLength(3);
  });

  it('returns every record when there is no filter', () => {
    expect(select([])).toEqual(['record-a', 'record-b', 'record-c']);
  });

  it('matches a record that satisfies either branch of an or group', () => {
    const rows = select([
      {
        id: 'g-1',
        type: 'group',
        operator: 'or',
        filters: [
          fieldFilter('f-1', 'f-status', 'is_in', ['o-done']),
          fieldFilter('f-2', 'f-priority', 'is_in', ['o-high']),
        ],
      },
    ]);

    expect(rows).toEqual(['record-a', 'record-b']);
  });

  it('requires every branch of an and group', () => {
    const rows = select([
      {
        id: 'g-1',
        type: 'group',
        operator: 'and',
        filters: [
          fieldFilter('f-1', 'f-status', 'is_in', ['o-todo']),
          fieldFilter('f-2', 'f-priority', 'is_in', ['o-low']),
        ],
      },
    ]);

    expect(rows).toEqual(['record-c']);
  });

  it('keeps the branches of an and group separated from each other', () => {
    // `is_empty` on a multi select produces a bare `... IS NULL OR ... = 0`.
    // Without its own parentheses the OR would swallow the second branch and
    // record-a, whose tag value is missing, would slip through.
    const rows = select([
      {
        id: 'g-1',
        type: 'group',
        operator: 'and',
        filters: [
          fieldFilter('f-1', 'f-tags', 'is_empty'),
          fieldFilter('f-2', 'f-status', 'is_in', ['o-todo']),
        ],
      },
    ]);

    expect(rows).toEqual(['record-c']);
  });

  it('combines a group with the other filters of the view', () => {
    const rows = select([
      fieldFilter('f-0', 'f-status', 'is_in', ['o-todo']),
      {
        id: 'g-1',
        type: 'group',
        operator: 'or',
        filters: [
          fieldFilter('f-1', 'f-priority', 'is_in', ['o-high']),
          fieldFilter('f-2', 'f-status', 'is_in', ['o-done']),
        ],
      },
    ]);

    expect(rows).toEqual(['record-b']);
  });

  it('drops a whole or group when one branch cannot be built', () => {
    // Keeping only the branches we understand would hide records that belong
    // in the view, so the group widens back to no filter at all.
    const rows = select([
      {
        id: 'g-1',
        type: 'group',
        operator: 'or',
        filters: [
          fieldFilter('f-1', 'f-status', 'is_in', ['o-done']),
          fieldFilter('f-2', 'f-file', 'is_in', ['anything']),
        ],
      },
    ]);

    expect(rows).toEqual(['record-a', 'record-b', 'record-c']);
  });

  it('keeps the usable branches of an and group', () => {
    // Dropping a branch of an AND can only widen the result, so what is left
    // still shows every record the full group would have shown.
    const rows = select([
      {
        id: 'g-1',
        type: 'group',
        operator: 'and',
        filters: [
          fieldFilter('f-1', 'f-status', 'is_in', ['o-todo']),
          fieldFilter('f-2', 'f-file', 'is_in', ['anything']),
        ],
      },
    ]);

    expect(rows).toEqual(['record-b', 'record-c']);
  });

  it('ignores a group that has no usable branch at all', () => {
    const rows = select([
      {
        id: 'g-1',
        type: 'group',
        operator: 'and',
        filters: [fieldFilter('f-1', 'f-file', 'is_in', ['anything'])],
      },
      {
        id: 'g-2',
        type: 'group',
        operator: 'or',
        filters: [],
      },
    ]);

    expect(rows).toEqual(['record-a', 'record-b', 'record-c']);
  });
});

it('names the column a condition was dropped for, and why', () => {
  const converted = convertExistingView(
    'database',
    {
      id: 'source-view',
      type: 'table',
      filter: {
        and: [
          { property: 'status', select: { equals: 'Done' } },
          { property: 'stage', select: { equals: 'Shipped' } },
        ],
      },
    },
    {
      status: {
        id: 'status',
        name: 'Status',
        type: 'select',
        select: { options: [{ id: 'done', name: 'Done' }] },
      },
      // A column the import could not type: it is text here, so no condition
      // on it can be read.
      stage: {
        id: 'stage',
        name: '工程',
        type: 'select',
        select: { options: [{ id: 'shipped', name: 'Shipped' }] },
      },
    },
    fields
  );
  // The condition it could read is kept; the other is reported by the name a
  // person reading the view would look for.
  expect(converted.details).toEqual([
    {
      code: 'view-filter',
      setting: '工程 (no select column here to read)',
      view: undefined,
      approximate: true,
    },
  ]);
  expect(Object.values(converted.settings?.filters ?? {})).toHaveLength(1);
});
