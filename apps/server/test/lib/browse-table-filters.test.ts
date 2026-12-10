import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import {
  SpecialId,
  type DatabaseViewFieldFilterAttributes,
  type DatabaseViewFilterAttributes,
  type FieldAttributes,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { buildBrowseTableFilterPredicate } from '@colanode/server/lib/browse-table-filters';

const noteId = "owner's.note";
const fields = {
  [noteId]: { id: noteId, name: 'Note', type: 'text', index: 'a0' },
  score: { id: 'score', name: 'Score', type: 'number', index: 'a1' },
  flag: { id: 'flag', name: 'Flag', type: 'boolean', index: 'a2' },
  status: { id: 'status', name: 'Status', type: 'select', index: 'a3' },
  tags: { id: 'tags', name: 'Tags', type: 'multi_select', index: 'a4' },
  date: { id: 'date', name: 'Date', type: 'date', index: 'a5' },
} satisfies Record<string, FieldAttributes>;

const row = (
  id: string,
  name: string | null | undefined,
  cells: Record<string, unknown>
) => ({
  id,
  attributes: {
    ...(name === undefined ? {} : { name }),
    fields: Object.fromEntries(
      Object.entries(cells).map(([fieldId, value]) => [fieldId, { value }])
    ),
  },
});

const fixtures = [
  row('a', 'Alpha', {
    [noteId]: 'line\nCafé',
    score: 10,
    flag: true,
    status: 'open',
    tags: ['red', 'green'],
  }),
  row('b', 'alpha', {
    [noteId]: "O'Reilly\\docs",
    score: 2,
    flag: false,
    status: 'closed',
    tags: ['blue'],
  }),
  row('c', '', { [noteId]: '', score: 0, flag: false, status: '', tags: [] }),
  row('d', null, {
    [noteId]: null,
    score: null,
    flag: null,
    status: null,
    tags: null,
  }),
  row('e', undefined, {}),
  row('f', 'Beta', {
    [noteId]: '[a_b]',
    score: -1,
    status: 'open',
    tags: ['RED'],
  }),
];

const filter = (
  fieldId: string,
  operator: string,
  value?: DatabaseViewFieldFilterAttributes['value']
): DatabaseViewFieldFilterAttributes => ({
  id: 'field-filter',
  type: 'field',
  fieldId,
  operator,
  value,
});

const queryRows = (filters: DatabaseViewFilterAttributes[]) => {
  const result = buildBrowseTableFilterPredicate(filters, fields);
  if (result.kind !== 'supported') throw new Error(JSON.stringify(result));
  return sql<{ id: string }>`
    select n.id from jsonb_to_recordset(${JSON.stringify(fixtures)}::jsonb)
      as n(id text, attributes jsonb)
    ${result.predicate ? sql`where ${result.predicate}` : sql``}
    order by n.id
  `;
};

const matches = async (filters: DatabaseViewFilterAttributes[]) =>
  (await queryRows(filters).execute(database)).rows
    .map(({ id }) => id)
    .join('');

const cases: Array<
  [string, string, DatabaseViewFieldFilterAttributes['value'], string]
> = [
  [SpecialId.Name, 'is_equal_to', 'Alpha', 'a'],
  [SpecialId.Name, 'is_not_equal_to', 'Alpha', 'bcf'],
  [SpecialId.Name, 'contains', 'ALPHA', 'ab'],
  [SpecialId.Name, 'starts_with', 'Al_', 'ab'],
  [SpecialId.Name, 'ends_with', 'TA', 'f'],
  [SpecialId.Name, 'does_not_contain', 'ALPHA', 'cf'],
  [SpecialId.Name, 'is_empty', undefined, 'de'],
  [SpecialId.Name, 'is_not_empty', undefined, 'abcf'],
  [noteId, 'contains', 'LINE%CAFÉ', 'a'],
  [noteId, 'contains', "O'Reilly\\", 'b'],
  [noteId, 'contains', '[A_B]', 'f'],
  [noteId, 'does_not_contain', 'docs', 'acf'],
  [noteId, 'is_equal_to', "O'Reilly\\docs", 'b'],
  [noteId, 'is_not_equal_to', "O'Reilly\\docs", 'acf'],
  [noteId, 'is_empty', undefined, 'de'],
  [noteId, 'is_not_empty', undefined, 'abcf'],
  ['score', 'is_equal_to', 0, 'c'],
  ['score', 'is_not_equal_to', 0, 'abf'],
  ['score', 'is_greater_than', 2, 'a'],
  ['score', 'is_less_than', 0, 'f'],
  ['score', 'is_greater_than_or_equal_to', 2, 'ab'],
  ['score', 'is_less_than_or_equal_to', 0, 'cf'],
  ['score', 'is_empty', undefined, 'de'],
  ['score', 'is_not_empty', undefined, 'abcf'],
  ['flag', 'is_true', undefined, 'a'],
  ['flag', 'is_false', undefined, 'bcdef'],
  ['status', 'is_in', ['open', 'closed'], 'abf'],
  ['status', 'is_not_in', ['open'], 'bc'],
  ['status', 'is_empty', undefined, 'de'],
  ['status', 'is_not_empty', undefined, 'abcf'],
  ['tags', 'is_in', ['green', 'blue'], 'ab'],
  ['tags', 'is_not_in', ['red'], 'bcdef'],
  ['tags', 'is_empty', undefined, 'cde'],
  ['tags', 'is_not_empty', undefined, 'abf'],
];

describe('saved Table filter predicates', () => {
  it.each(cases)(
    'matches %s %s %j',
    async (fieldId, operator, value, expected) => {
      expect(await matches([filter(fieldId, operator, value)])).toBe(expected);
    }
  );

  it('ANDs top-level clauses and honors AND/OR groups and inactive controls', async () => {
    const group: DatabaseViewFilterAttributes = {
      id: 'group',
      type: 'group',
      operator: 'or',
      filters: [
        filter('score', 'is_greater_than', 8),
        filter('tags', 'is_in', ['blue']),
        filter(noteId, 'contains', ''),
      ],
    };
    const other = filter('status', 'is_not_in', ['closed']);
    expect(await matches([group, other])).toBe('a');
    expect(
      await matches([
        {
          ...group,
          operator: 'and',
          filters: [
            filter('score', 'is_greater_than', 0),
            filter('flag', 'is_false'),
          ],
        },
      ])
    ).toBe('b');
    expect(
      buildBrowseTableFilterPredicate(
        [
          filter(noteId, 'is_equal_to', ''),
          filter('score', 'is_equal_to', null),
          filter('status', 'is_in', []),
          { ...group, filters: [filter('tags', 'is_not_in', [])] },
        ],
        fields
      )
    ).toEqual({ kind: 'supported', predicate: null });
  });

  it('rejects the whole filter set if an active clause is unsupported', () => {
    for (const [item, reason] of [
      [filter('date', 'is_empty'), 'field_type'],
      [filter('missing', 'is_empty'), 'field_not_found'],
      [filter('status', 'unknown_operator', []), 'operator'],
      [filter('flag', 'is_empty'), 'operator'],
      [filter('score', 'is_greater_than', '2'), 'value'],
      [filter(noteId, 'contains', 'x\0y'), 'value'],
    ] as const) {
      const group = {
        type: 'group',
        id: 'group',
        operator: 'or',
        filters: [filter('flag', 'is_true'), item],
      } as const;
      const result = buildBrowseTableFilterPredicate(
        [{ ...group, filters: [...group.filters] }],
        fields
      );
      expect(result).toEqual({
        kind: 'unsupported',
        reason,
        filterId: item.id,
        fieldId: item.fieldId,
        operator: item.operator,
      });
    }
  });

  it('binds field paths and values instead of embedding text in SQL', () => {
    const value = "O'Reilly\\docs";
    const compiled = queryRows([filter(noteId, 'is_equal_to', value)]).compile(
      database
    );
    expect(compiled.sql).not.toContain(noteId);
    expect(compiled.sql).not.toContain(value);
    expect(compiled.parameters).toContainEqual(['fields', noteId, 'value']);
    expect(compiled.parameters).toContain(value);
  });
});
