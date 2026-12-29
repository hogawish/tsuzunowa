import { describe, expect, it } from 'vitest';

import {
  adaptFiltersToFields,
  adaptLateFields,
  adaptViewToField,
  carryLateValues,
  clearCell,
  convertRow,
  generateId,
  IdType,
  OptionNames,
  planFieldChange,
  readFieldCell,
  replaceFieldReferences,
  type ConvertibleField,
  type ConvertibleFieldType,
  type DatabaseViewAttributes,
  type FieldAttributes,
  type FieldValue,
} from '@colanode/core';

type Values = Record<string, FieldValue>;

const column = (type: ConvertibleFieldType, options?: string[]) =>
  ({
    id: 'old',
    type,
    name: 'Column',
    index: 'a0',
    ...(options && {
      options: Object.fromEntries(
        options.map((name, at) => [
          name.toLowerCase(),
          { id: name.toLowerCase(), name, color: 'red', index: `a${at}` },
        ])
      ),
    }),
  }) as ConvertibleField;

/** Changes the type of a column over a whole table, as the server does. */
const change = (
  rows: Values[],
  from: ConvertibleField,
  type: ConvertibleFieldType,
  zone = 'UTC'
) => {
  const to = planFieldChange(from, type, generateId(IdType.Field), zone);
  const options = new OptionNames(
    ('options' in to ? to.options : undefined) ?? {},
    true
  );
  const statuses: string[] = [];
  const next = rows.map((row) => {
    const { status, value } = convertRow(row, from, to, options);
    statuses.push(status);
    const { [to.id]: _, ...rest } = row;
    return value ? { ...rest, [to.id]: value } : rest;
  });
  return { rows: next, field: to, statuses };
};

const text = (value: string): FieldValue => ({ type: 'text', value });
const string = (value: string): FieldValue => ({ type: 'string', value });
const number = (value: number): FieldValue => ({ type: 'number', value });
const list = (...value: string[]): FieldValue => ({
  type: 'string_array',
  value,
});

const shown = (rows: Values[], field: ConvertibleField) =>
  rows.map((row) => {
    const cell = readFieldCell(row, field);
    return cell.original === null ? cell.text : `(${cell.original})`;
  });

const convertText = (type: ConvertibleFieldType, values: string[]) => {
  const result = change(
    values.map((value) => ({ old: text(value) })),
    column('text'),
    type
  );
  return shown(result.rows, result.field);
};

describe('what each type reads', () => {
  it('reads a number nobody can take for another, and keeps the rest', () => {
    expect(
      convertText('number', [' 12 ', '-1.5', '1e3', '1,234', '100 yen', ' '])
    ).toEqual(['12', '-1.5', '1000', '1234', '(100 yen)', null]);
    expect(
      convertText('number', ['-1,234,567.5', '12,34', '1234,567', '0,123'])
    ).toEqual(['-1234567.5', '(12,34)', '(1234,567)', '(0,123)']);
  });

  it('reads a day whose year comes first, and keeps the rest', () => {
    expect(
      convertText('date', [
        '2026-01-05',
        'January 5, 2026',
        '2026/1/5',
        '2026/01/05',
        '2026/1/5 9:30 PM (GMT+9)',
        '2026/1/5 9:30 PM (EST)',
        '1/5/2026',
        '2026/2/30',
        '2026-02-30',
        '2026-01-05 → 2026-01-07',
        'soon',
      ])
    ).toEqual([
      '2026-01-05',
      '2026-01-05',
      '2026-01-05',
      '2026-01-05',
      '2026-01-05',
      '(2026/1/5 9:30 PM (EST))',
      '(1/5/2026)',
      '(2026/2/30)',
      '(2026-02-30)',
      '(2026-01-05 → 2026-01-07)',
      '(soon)',
    ]);
  });

  it('reads a time of day on the clock it is given', () => {
    const { rows, field } = change(
      [{ old: text('2026-01-05T06:00') }],
      column('text'),
      'date',
      'Asia/Tokyo'
    );
    expect(rows[0]![field.id]).toEqual(string('2026-01-04T21:00:00.000Z'));
  });

  it('reads checkboxes', () => {
    expect(convertText('boolean', ['Yes', 'FALSE', '1', 'maybe'])).toEqual([
      'Yes',
      'No',
      '(1)',
      '(maybe)',
    ]);
    const numbers = change(
      [{ old: number(1) }, { old: number(0) }, { old: number(2) }],
      column('number'),
      'boolean'
    );
    expect(shown(numbers.rows, numbers.field)).toEqual(['Yes', 'No', '(2)']);
  });

  it('makes one option of the same text, in the order it appears', () => {
    const { rows, field } = change(
      ['b', 'a', ' b ', '\u30ab\u3099', '\u30ac', 'two\nlines'].map(
        (value) => ({ old: text(value) })
      ),
      column('text'),
      'select'
    );
    expect(shown(rows, field)).toEqual([
      'b',
      'a',
      'b',
      '\u30ac',
      '\u30ac',
      '(two\nlines)',
    ]);
    const options = Object.values(
      field.type === 'select' ? field.options! : {}
    ).sort((a, b) => (a.index < b.index ? -1 : 1));
    expect(options.map(({ name }) => name)).toEqual(['b', 'a', '\u30ac']);
    expect(new Set(options.map(({ color }) => color)).size).toBe(3);
  });

  it('splits a list into options', () => {
    expect(convertText('multi_select', ['a, b,a', 'b\u3001c', ','])).toEqual([
      'a, b',
      'b, c',
      '(,)',
    ]);
  });

  it('keeps the options between the two kinds of select', () => {
    const many = change(
      [{ old: list('a') }, { old: list('b', 'a') }, { old: list() }],
      column('multi_select', ['A', 'B']),
      'select'
    );
    expect(many.rows[0]![many.field.id]).toEqual(string('a'));
    expect(shown(many.rows, many.field)).toEqual(['A', '(B, A)', null]);
  });
});

const sample: Record<ConvertibleFieldType, FieldValue[]> = {
  text: ['1,234', ' 12.0 ', 'yes', 'January 5, 2026', 'a, b', 'x\ny', ' '].map(
    text
  ),
  url: [string('https://example.com/a,b'), string('12')],
  email: [string('someone@example.com')],
  phone: [string('0312345678'), string('+81 3 1234 5678')],
  number: [number(0), number(1), number(-2.5), number(1e21)],
  date: [
    string('2026-01-05T00:00:00.000Z'),
    string('2026-01-05T09:30:00.000Z'),
  ],
  boolean: [
    { type: 'boolean', value: true },
    { type: 'boolean', value: false },
  ],
  select: [string('a'), string('b')],
  multi_select: [list('a'), list('b', 'a'), list()],
};
const types = Object.keys(sample) as ConvertibleFieldType[];
const start = (type: ConvertibleFieldType) =>
  column(type, type.includes('select') ? ['A', 'B'] : undefined);

describe('going back', () => {
  it('gives every value back as it was, by way of any other types', () => {
    for (const type of types)
      for (const second of types)
        for (const third of types) {
          if (second === type || third === type || second === third) continue;
          const original = sample[type].map((value) => ({ old: value }));
          let step = change(original, start(type), second);
          step = change(step.rows, step.field, third);
          step = change(step.rows, step.field, type);
          expect(step.field.id).toBe('old');
          expect(
            step.rows.map((row) => row.old),
            `${type} > ${second} > ${third} > ${type}`
          ).toEqual(sample[type]);
        }
  });

  it('shows something for every value that was there', () => {
    for (const from of types)
      for (const to of types) {
        if (from === to) continue;
        const before = sample[from].map((value) => ({ old: value }));
        const step = change(before, start(from), to);
        const was = shown(before, start(from));
        shown(step.rows, step.field).forEach((now, at) => {
          if (was[at] !== null) expect(now, `${from} > ${to}`).not.toBeNull();
        });
      }
  });

  it('takes along what was edited, cleared or added in between', () => {
    const rows = ['1,234', '5.0', '6', '7'].map((value) => ({
      old: text(value),
    }));
    const { rows: next, field } = change(rows, column('text'), 'number');
    next[0]![field.id] = number(9);
    clearCell(next[2]!, field.id, field);
    next.push({ [field.id]: number(8) } as never);
    const back = change(next, field, 'text');
    expect(back.rows.map((row) => row.old)).toEqual([
      text('9'),
      text('5.0'),
      undefined,
      text('7'),
      text('8'),
    ]);
  });

  it('keeps an option that was renamed in between', () => {
    const { rows, field } = change(
      [{ old: text('a') }],
      column('text'),
      'select'
    );
    const [id] = Object.keys(field.type === 'select' ? field.options! : {});
    const renamed = {
      ...field,
      options: { [id!]: { id: id!, name: 'z', color: 'red', index: 'a0' } },
    } as ConvertibleField;
    expect(change(rows, renamed, 'text').rows[0]!.old).toEqual(text('z'));
  });
});

describe('writes that arrive under the old column', () => {
  const setUp = () => {
    const { rows, field } = change(
      [{ old: text('12') }],
      column('text'),
      'number'
    );
    return { row: rows[0]!, field, fields: { [field.id]: field } };
  };

  it('converts them', () => {
    const { row, field, fields } = setUp();
    expect(carryLateValues(row, { ...row, old: text('15') }, fields)).toEqual({
      [field.id]: number(15),
    });
    expect(carryLateValues({}, { old: text('3') }, fields)).toEqual({
      [field.id]: number(3),
    });
  });

  it('shows one that cannot be converted, and follows a clearing', () => {
    const { row, field, fields } = setUp();
    const late = { ...row, old: text('later') };
    expect(carryLateValues(row, late, fields)).toEqual({ [field.id]: null });
    const { [field.id]: _, ...after } = late;
    expect(readFieldCell(after, field).original).toBe('later');
    expect(
      carryLateValues(row, { [field.id]: row[field.id]! }, fields)
    ).toEqual({ [field.id]: null });
  });

  it('shows a value that is still to be converted, and none once emptied', () => {
    const { row, field, fields } = setUp();
    const waiting = { old: row.old! };
    expect(readFieldCell(waiting, field)).toEqual({
      value: undefined,
      text: null,
      original: '12',
    });
    const again = change([row], field, 'select').field;
    expect(readFieldCell(waiting, again).original).toBe('12');

    // An older version takes away the value it knows, the server the others.
    expect(carryLateValues(row, waiting, fields)).toEqual({ old: null });
    const emptied = { ...row };
    clearCell(emptied, field.id, field);
    expect(emptied).toEqual({});
  });

  it('uncovers an original that was written over, and removes it next', () => {
    const { rows, field } = change(
      [{ old: text('about 90') }],
      column('text'),
      'number'
    );
    const row = { ...rows[0]!, [field.id]: number(90) };
    expect(readFieldCell(row, field)).toMatchObject({
      text: '90',
      original: null,
    });
    // The server does the same for a version that only takes the 90 away.
    expect(
      carryLateValues(row, { old: row.old! }, { [field.id]: field })
    ).toEqual({});
    clearCell(row, field.id, field);
    expect(readFieldCell(row, field).original).toBe('about 90');
    clearCell(row, field.id, field);
    expect(row).toEqual({});
  });

  it('leaves a newer value under the new type alone', () => {
    const { row, field, fields } = setUp();
    const edited = { ...row, [field.id]: number(99) };
    expect(
      carryLateValues(edited, { ...edited, old: text('15') }, fields)
    ).toEqual({});
  });

  it('goes through every type in between', () => {
    const first = change([{ old: text('1') }], column('text'), 'number');
    const second = change(first.rows, first.field, 'boolean');
    const row = second.rows[0]!;
    expect(
      carryLateValues(
        row,
        { ...row, old: text('0') },
        { [second.field.id]: second.field }
      )
    ).toEqual({
      [first.field.id]: number(0),
      [second.field.id]: { type: 'boolean', value: false },
    });
  });

  it('drops an old column that an edit brought back, but not its options', () => {
    const { field } = change([{ old: string('a') }], start('select'), 'text');
    const before = { [field.id]: field } as Record<string, FieldAttributes>;
    const { previous: _, ...plain } = field;
    const after = adaptLateFields(before, {
      [field.id]: plain as FieldAttributes,
      old: column('select', ['A', 'B', 'C']),
    });
    expect(Object.keys(after)).toEqual([field.id]);
    const kept = after[field.id] as ConvertibleField;
    expect(Object.keys(kept.previous![0]!.options!)).toEqual(['a', 'b', 'c']);
  });

  it('points other columns at the new one', () => {
    const rollup = { id: 'r', type: 'rollup', targetFieldId: 'old' };
    expect(
      replaceFieldReferences({ r: rollup as never }, 'old', 'new')
    ).toEqual({ r: { ...rollup, targetFieldId: 'new' } });
    const formula = {
      id: 'f',
      type: 'rollup',
      expression: 'IF([old] > 1, "[old]", [older])',
    };
    expect(
      replaceFieldReferences({ f: formula as never }, 'old', 'new')
    ).toEqual({
      f: { ...formula, expression: 'IF([new] > 1, "[old]", [older])' },
    });
  });

  it('points a formula made on a device that was offline at the new one', () => {
    const { field } = change([{ old: text('1') }], start('text'), 'number');
    const before = { [field.id]: field } as Record<string, FieldAttributes>;
    const formula = { id: 'f', type: 'rollup', expression: '[old] * 2' };
    expect(adaptLateFields(before, { ...before, f: formula as never })).toEqual(
      {
        ...before,
        f: { ...formula, expression: `[${field.id}] * 2` },
      }
    );
  });
});

describe('views', () => {
  const view = (extra: Partial<DatabaseViewAttributes>) =>
    ({
      type: 'database_view',
      parentId: 'db',
      layout: 'table',
      name: 'View',
      index: 'a0',
      ...extra,
    }) as DatabaseViewAttributes;
  const filter = (operator: string, value?: string | string[]) => ({
    f: { id: 'f', type: 'field' as const, fieldId: 'old', operator, value },
  });
  const adapt = (
    saved: DatabaseViewAttributes,
    from: ConvertibleFieldType,
    to: ConvertibleFieldType
  ) => {
    const field = planFieldChange(start(from), to, 'new');
    return { ...adaptViewToField(saved, field), field };
  };

  it('carries the width, the sort and the filters that still make sense', () => {
    const result = adapt(
      view({
        fields: { old: { id: 'old', width: 120 } },
        sorts: { s: { id: 's', fieldId: 'old', direction: 'asc' } },
        filters: filter('is_empty'),
      }),
      'text',
      'number'
    );
    expect(result.lost).toEqual([]);
    expect(result.view.fields).toEqual({ new: { id: 'new', width: 120 } });
    expect(result.view.sorts!.s!.fieldId).toBe('new');
    expect(result.view.filters!.f).toMatchObject({ fieldId: 'new' });
  });

  it('carries a board and its order between the two kinds of select', () => {
    const { view: next, lost } = adapt(
      view({
        layout: 'board',
        groupBy: 'old',
        boardCardOrder: { '["old","a"]': ['r1'], '["old",null]': ['r2'] },
        filters: filter('is_in', ['a']),
      }),
      'select',
      'multi_select'
    );
    expect(lost).toEqual([]);
    expect(next.groupBy).toBe('new');
    expect(next.boardCardOrder).toEqual({
      '["new","a"]': ['r1'],
      '["new",null]': ['r2'],
    });
  });

  it('names what stops working, and gives it back with the type', () => {
    const cases = [
      ['filter', 'text', view({ filters: filter('contains', 'x') })],
      ['group', 'select', view({ layout: 'board', groupBy: 'old' })],
      ['calendar', 'date', view({ layout: 'calendar', groupBy: 'old' })],
      ['timeline', 'date', view({ timeline: { startFieldId: 'old' } })],
    ] as const;
    for (const [loss, type, saved] of cases) {
      const away = adapt(saved, type, 'number');
      expect(away.lost).toEqual([loss]);
      const back = planFieldChange(away.field, type, 'unused');
      expect(adaptViewToField(away.view, back).view).toEqual(saved);
    }
  });

  it('follows filters a person keeps on their own device', () => {
    const field = planFieldChange(start('text'), 'url', 'new');
    expect(
      adaptFiltersToFields(filter('contains', 'x'), [field]).f
    ).toMatchObject({ fieldId: 'new', operator: 'contains' });
  });
});
