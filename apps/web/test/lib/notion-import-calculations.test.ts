import { expect, it } from 'vitest';

import type { FieldAttributes, FieldValue } from '@colanode/core';
import {
  isShownResult,
  planNotionCalculations,
  type NotionColumnSettings,
  type UnknownResult,
} from '@colanode/ui/lib/notion-import-calculations';
import {
  keepsNotionResults,
  readShownDay,
} from '@colanode/ui/lib/notion-import-fields';

const field = (id: string, type: FieldAttributes['type'], rest: object = {}) =>
  ({ id, type, name: id, index: id, ...rest }) as FieldAttributes;

const table = (
  id: string,
  fields: FieldAttributes[],
  settings: Record<string, NotionColumnSettings>,
  rows: Record<string, string | number | string[]>[]
) => ({
  id,
  fields,
  settings,
  records: rows.map((row, index) => ({
    id: `${id}${index}`,
    name: `Row ${index}`,
    fields: Object.fromEntries(
      Object.entries(row).map(([name, value]) => [
        name,
        {
          type: Array.isArray(value)
            ? 'string_array'
            : typeof value === 'number'
              ? 'number'
              : 'text',
          value,
        } as FieldValue,
      ])
    ),
  })),
});

const formula = (expression: string) => ({ type: 'formula', expression });
const numbers = { A: { type: 'number' }, B: { type: 'number' } };
const plan = (
  expression: string,
  rows: Record<string, string | number>[],
  settings: Record<string, NotionColumnSettings> = numbers
) =>
  planNotionCalculations(
    [
      table(
        't',
        [field('A', 'number'), field('B', 'number'), field('F', 'text')],
        { ...settings, F: formula(expression) },
        rows
      ),
    ],
    readShownDay
  )[0]!;

it.each<
  [
    string,
    Parameters<typeof isShownResult>[0],
    string,
    number | undefined,
    boolean,
  ]
>([
  ['number', 5, '5', 0, true],
  ['number', 1234.5, '1,234.5', 1, true],
  ['number', 0.375, '0.4', 1, true],
  ['number', 0.375, '0.3', 1, false],
  ['number', 2.5, '3', 0, false],
  ['number', 2 / 3, '66.6666666667%', 10, true],
  ['number', 1200, '$1,200', 0, true],
  ['number', 12, '12 34', 0, false],
  ['number', 0, '', 0, false],
  // Notion gives twelve decimals at most.
  ['number', 1 / 60, '0.016666666667', undefined, true],
  ['number', 0.05, '0.0500001', undefined, false],
  ['number', null, '', 0, true],
  ['number', null, '0', 0, false],
  ['number', { error: 'zero' }, '', 0, false],
  ['boolean', true, 'Yes', 0, true],
  ['boolean', false, 'Yes', 0, false],
  ['text', 'a\nb', 'a\r\nb', 0, true],
  ['text', 'a', 'A', 0, false],
  ['date', '2026-03-04', 'March 4, 2026', 0, true],
  ['date', '2026-03-04', '2026/03/05', 0, false],
  // The column here would lose the time of day.
  ['date', '2026-03-04', 'March 4, 2026 9:00 AM', 0, false],
])('compares the %s %j with %j', (type, value, shown, digits, expected) => {
  expect(
    isShownResult(
      value,
      type as Parameters<typeof isShownResult>[1],
      shown,
      readShownDay,
      digits
    )
  ).toBe(expected);
});

it('makes a column only when every row gives what the export shows', () => {
  const made = plan('prop("A") + prop("B")', [
    { A: 1, B: 2, F: '3' },
    { A: 1, F: '1' },
  ]);
  expect(made).toMatchObject({ sourceFieldId: 'F', rows: 2 });
  expect(
    plan('prop("A") + prop("B")', [
      { A: 1, B: 2, F: '3' },
      { A: 1, F: '7' },
    ])
  ).toMatchObject({
    problems: [{ reason: 'different', detail: '1' }],
    different: {
      count: 1,
      rows: 2,
      examples: [{ record: 't1', shown: '7', calculated: '1' }],
    },
  });
});

it('gives for nothing divided by nothing what the export shows for it', () => {
  const blank = plan('prop("A") / prop("B")', [{ A: 1, B: 2, F: '0.5' }, {}]);
  expect(blank).toMatchObject({
    field: { expression: 'IF([B] = 0, IF(FALSE, 0), [A] / [B])' },
  });
  const zero = plan('prop("A") / prop("B")', [
    { A: 1, B: 2, F: '0.5' },
    { F: '0' },
  ]);
  expect(zero).toMatchObject({
    field: {
      expression: 'IF([B] = 0, IF([A] = 0, 0, IF(FALSE, 0)), [A] / [B])',
    },
  });
  // Not filled in is a zero there, and a zero is not.
  const empty = plan('prop("A") / prop("B")', [
    { A: 1, F: '' },
    { A: 0, F: '' },
    { F: '0' },
  ]);
  expect(empty).toMatchObject({
    field: {
      expression: 'IF([B] = 0, IF(ISBLANK([A]), 0, IF(FALSE, 0)), [A] / [B])',
    },
  });
});

it('does not take a result that Notion gave whole for a rounded one', () => {
  const rows = [
    { A: 1.5, B: 0, F: '1.5' },
    { A: 1.54, B: 0, F: '1.5' },
    { A: 2, B: 0, F: '' },
  ];
  const [made] = planNotionCalculations(
    [
      {
        ...table(
          't',
          [field('A', 'number'), field('B', 'number'), field('F', 'text')],
          { ...numbers, F: formula('prop("A") + prop("B")') },
          rows
        ),
        unrounded: new Map([['F', new Map([['t2', 'not-read' as const]])]]),
      },
    ],
    readShownDay
  );
  // An empty result nobody could read says nothing about the third row.
  expect(made).toMatchObject({
    problems: [
      { reason: 'different', detail: '1' },
      { reason: 'unknown', detail: '1' },
    ],
    unknown: { 'not-read': 1 },
    different: { count: 1, rows: 2, examples: [{ record: 't1' }] },
  });
});

it('makes no column while the result of a row is not known', () => {
  const plan = (unknown: [string, UnknownResult][], empty: string) =>
    planNotionCalculations(
      [
        {
          ...table(
            'p',
            [
              field('Tasks', 'relation', { databaseId: 't' }),
              field('A', 'number'),
              field('Total', 'text'),
              field('Twice', 'text'),
              field('Next', 'text'),
            ],
            {
              Tasks: { type: 'relation' },
              Total: {
                type: 'rollup',
                rollup: { relation: 'Tasks', target: 'Hours', function: 'max' },
              },
              Twice: formula('if(empty(prop("A")), prop("A"), prop("A") * 2)'),
              Next: formula('prop("Total") + 1'),
              A: { type: 'number' },
            },
            [
              { Tasks: ['t0', 't1'], Total: '3', A: 2, Twice: '4', Next: '4' },
              { Tasks: ['t0'], Total: '2', A: 1, Twice: '2', Next: '3' },
              { Total: empty, Twice: empty, Next: '1' },
            ]
          ),
          unrounded: new Map(
            ['Total', 'Twice', 'Next'].map((name) => [
              name,
              new Map(name === 'Next' ? [] : unknown),
            ])
          ),
        },
        table('t', [field('Hours', 'number')], { Hours: { type: 'number' } }, [
          { Hours: 2 },
          { Hours: 3 },
        ]),
      ],
      readShownDay
    );
  const find = (made: ReturnType<typeof plan>, name: string) =>
    made.find((each) => each.name === name)!;

  // An empty result is a result, and agrees with an empty one.
  const known = plan([], '');
  expect(known.map(({ problems }) => problems)).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  expect(find(known, 'Total')).toMatchObject({ rows: 3 });

  // The same cells, but nobody knows whether the last ones are empty.
  for (const reason of ['not-read', 'incomplete', 'withheld'] as const) {
    const made = plan([['p2', reason]], '');
    for (const name of ['Total', 'Twice']) {
      expect(find(made, name)).toMatchObject({
        problems: [{ reason: 'unknown', detail: '1' }],
        unknown: { [reason]: 1 },
      });
      expect(find(made, name)).not.toHaveProperty('field');
      expect(find(made, name)).not.toHaveProperty('different');
    }
    expect(find(made, 'Next')).toMatchObject({
      problems: [{ reason: 'column', detail: 'Total' }],
    });
  }

  const none = plan(
    [
      ['p0', 'incomplete'],
      ['p1', 'not-read'],
      ['p2', 'not-read'],
    ],
    ''
  );
  expect(find(none, 'Total')).toMatchObject({
    problems: [{ reason: 'results' }],
    unknown: { incomplete: 1, 'not-read': 2 },
  });
});

it('leaves out what it cannot check or read', () => {
  const problems = (calculation: ReturnType<typeof plan>) =>
    calculation.problems?.map(({ reason }) => reason);
  expect(problems(plan('prop("A")', []))).toEqual(['results']);
  // A number column that is text here, and one that the settings do not have.
  expect(problems(plan('prop("A")', [{}], { A: { type: 'people' } }))).toEqual([
    'column',
  ]);
  expect(problems(plan('prop("A")', [{}], {}))).toEqual(['column']);
});

it('makes the columns that others read first, and none that read a failed one', () => {
  const made = planNotionCalculations(
    [
      table(
        'p',
        [
          field('Tasks', 'relation', { databaseId: 't' }),
          field('Twice', 'text'),
          field('Total', 'text'),
          field('Rows', 'text'),
          field('Bad', 'text'),
          field('Worse', 'text'),
        ],
        {
          Tasks: { type: 'relation', id: 'x%3Ay' },
          Twice: formula('prop("Total") * 2'),
          Total: {
            type: 'rollup',
            rollup: { relation: 'Tasks', target: 'Hours', function: 'sum' },
          },
          Rows: formula('{{notion:block_property:x%3Ay:0:1}}.length()'),
          Names: {
            type: 'rollup',
            rollup: {
              relation: 'Tasks',
              target: 'Hours',
              function: 'show_original',
            },
          },
          Bad: formula('prop("Total") + 1'),
          Worse: formula('prop("Bad") + 1'),
        },
        [
          {
            Tasks: ['t0', 't1'],
            Twice: '10',
            Total: '5',
            Rows: '2',
            Bad: '5',
            Worse: '6',
          },
        ]
      ),
      table('t', [field('Hours', 'number')], { Hours: { type: 'number' } }, [
        { Hours: 2 },
        { Hours: 3 },
      ]),
    ],
    readShownDay
  );
  const byName = Object.fromEntries(made.map((each) => [each.name, each]));
  expect(byName.Total).toMatchObject({
    field: {
      relationFieldId: 'Tasks',
      targetFieldId: 'Hours',
      aggregation: 'sum',
    },
  });
  const total = byName.Total as { field: { id: string } };
  expect(byName.Twice).toMatchObject({
    field: { expression: `[${total.field.id}] * 2` },
  });
  expect(byName.Rows).toMatchObject({
    type: 'formula',
    field: { relationFieldId: 'Tasks', aggregation: 'count' },
  });
  expect(byName.Bad).toMatchObject({ problems: [{ reason: 'different' }] });
  expect(byName.Worse).toMatchObject({
    problems: [{ reason: 'column', detail: 'Bad' }],
  });
  expect(byName.Names).toMatchObject({
    problems: [{ reason: 'aggregation', detail: 'show_original' }],
  });
});

it('knows the columns that keep results of Notion by their names', () => {
  expect(
    ['Used(Notionの値)', 'Used(Notionの値) (2)', 'Used', 'Used(Notion)'].map(
      keepsNotionResults
    )
  ).toEqual([true, true, false, false]);
});
