// The server exports a view with buildRecordFilter, and the screen shows it
// with buildFiltersExpression. A row only one of them leaves in is either
// missing from an export or, worse, disclosed by it.
import {
  createCollection,
  createLiveQueryCollection,
  eq,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { expect, it } from 'vitest';

import {
  buildRecordFilter,
  type DatabaseViewFilterAttributes,
  type FieldAttributes,
  getShownType,
  type SortableRecord,
} from '@colanode/core';
import { buildFiltersExpression } from '@colanode/ui/hooks/use-records-query';
import { readFilters } from '@colanode/ui/lib/databases';

const types = [
  'boolean',
  'collaborator',
  'created_at',
  'created_by',
  'date',
  'email',
  'file',
  'multi_select',
  'number',
  'phone',
  'relation',
  'rollup',
  'select',
  'text',
  'updated_at',
  'updated_by',
  'url',
] as const;
const fields = Object.fromEntries(
  types.map((type) => [type, { id: type, type, name: type, index: type }])
) as Record<string, FieldAttributes>;
// A formula is a rollup that is compared as what it gives.
for (const resultType of ['boolean', 'date', 'number', 'text'])
  fields[`formula ${resultType}`] = {
    id: `formula ${resultType}`,
    type: 'rollup',
    name: resultType,
    index: resultType,
    expression: '1',
    resultType,
  };

const operators = [
  'is_equal_to',
  'is_not_equal_to',
  'contains',
  'does_not_contain',
  'starts_with',
  'ends_with',
  'is_empty',
  'is_not_empty',
  'is_true',
  'is_false',
  'is_me',
  'is_not_me',
  'is_in',
  'is_not_in',
  'is_greater_than',
  'is_less_than',
  'is_greater_than_or_equal_to',
  'is_less_than_or_equal_to',
  'is_on_or_after',
  'is_on_or_before',
  'is_after',
  'is_before',
  'equals',
  'unheard_of',
];
const values = [
  null,
  '',
  'a',
  'A_b',
  '100%',
  'x.y',
  0,
  2,
  true,
  '2026-01-02',
  '2026-01-02T09:00:00.000Z',
  [],
  ['me'],
  ['a', 'you'],
];

const texts = ['', 'a', 'AxB', '100% x.y\nend', 'xzy', '2026-01-02', 'me'];
const lists = [[], ['a'], ['me', 'b'], ['you']];
const records: SortableRecord[] = Array.from({ length: 16 }, (_, i) => {
  const text = texts[i % texts.length]!;
  const list = lists[i % lists.length]!;
  const held = Object.fromEntries(
    Object.values(fields).flatMap((field) => {
      if (i % 4 === 3) return [];
      const type = getShownType(field);
      const value =
        type === 'boolean'
          ? { type: 'boolean', value: i % 2 === 0 }
          : type === 'number'
            ? { type: 'number', value: (i % 4) - 1 }
            : ['collaborator', 'multi_select', 'relation', 'file'].includes(
                  type
                )
              ? { type: 'string_array', value: list }
              : { type: 'string', value: text };
      return [[field.id, value]];
    })
  );
  return {
    id: `r${String(i).padStart(2, '0')}`,
    name: text,
    createdAt: `2026-01-0${1 + (i % 3)}T09:00:00.000Z`,
    createdBy: ['me', 'you', 'a'][i % 3]!,
    updatedAt: i % 3 ? `2026-01-0${1 + (i % 4)}T00:00:00.000Z` : null,
    updatedBy: i % 3 ? ['me', 'you'][i % 2]! : null,
    fields: held as SortableRecord['fields'],
  };
});

const nodes = createCollection(
  localOnlyCollectionOptions({
    getKey: (record: SortableRecord) => record.id,
    initialData: records,
  })
);

const onScreen = async (filters: DatabaseViewFilterAttributes[]) => {
  const read = Object.values(
    readFilters(
      Object.fromEntries(filters.map((filter) => [filter.id, filter])),
      Object.values(fields)
    )
  );
  const live = createLiveQueryCollection((q) =>
    q
      .from({ nodes })
      .where(
        ({ nodes }) =>
          buildFiltersExpression(read, fields, 'me', nodes as never) ?? eq(1, 1)
      )
  );
  await live.preload();
  const ids = live.toArray.map((record) => record.id).sort();
  await live.cleanup();
  return ids;
};
const exported = (filters: DatabaseViewFilterAttributes[]) =>
  records.filter(buildRecordFilter(filters, fields, 'me')).map(({ id }) => id);

const field = (fieldId: string, operator: string, value: unknown) =>
  ({
    id: `${fieldId}-${operator}`,
    type: 'field',
    fieldId,
    operator,
    value,
  }) as Extract<DatabaseViewFilterAttributes, { type: 'field' }>;

it.each(['name', 'gone', ...Object.keys(fields)])(
  'leaves in the same rows as the screen for a filter on %s',
  async (fieldId) => {
    const different: unknown[] = [];
    let narrowed = 0;
    for (const operator of operators)
      for (const value of values) {
        const filters = [field(fieldId, operator, value)];
        const [screen, server] = [await onScreen(filters), exported(filters)];
        if (server.length < records.length) narrowed++;
        if (JSON.stringify(screen) !== JSON.stringify(server))
          different.push({ operator, value, screen, server });
      }
    expect(different).toEqual([]);
    // A comparison in which neither side filters anything proves nothing.
    if (!['gone', 'file'].includes(fieldId))
      expect(narrowed).toBeGreaterThan(0);
  }
);

it('joins groups like the screen, including a branch nobody can read', async () => {
  const branches = [
    field('select', 'is_not_in', ['a']),
    field('text', 'does_not_contain', 'a'),
    field('number', 'is_greater_than', 0),
    field('file', 'is_in', ['a']),
    field('date', 'is_empty', null),
  ];
  for (const operator of ['and', 'or'] as const)
    for (const first of branches)
      for (const second of branches) {
        const filters: DatabaseViewFilterAttributes[] = [
          { id: 'g', type: 'group', operator, filters: [first, second] },
          field('boolean', 'is_false', null),
        ];
        expect(exported(filters)).toEqual(await onScreen(filters));
      }
});

it('finds the rows whose original was not converted, as the screen does', async () => {
  // Every column was each of these before, the last of them most recently.
  const earlier = ['multi_select', 'number', 'text'] as const;
  const changed = [
    'boolean',
    'date',
    'email',
    'phone',
    'select',
    'url',
  ] as const;
  const previous = earlier.map((type) => ({ id: type, type }));
  const restore = changed.map((type) => {
    const before = fields[type]!;
    fields[type] = { ...before, id: 'new-' + type, previous } as never;
    fields['new-' + type] = fields[type]!;
    return () => {
      fields[type] = before;
      delete fields['new-' + type];
    };
  });
  for (const type of changed) {
    const filters = [field('new-' + type, 'is_not_converted', null)];
    const found = exported(filters);
    expect(found).toEqual(await onScreen(filters));
    // One row in four holds nothing at all.
    expect(found).toHaveLength(12);
  }
  restore.forEach((undo) => undo());
  // A column whose type was never changed has none, and hides no row.
  expect(exported([field('url', 'is_not_converted', null)])).toHaveLength(16);
});
