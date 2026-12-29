import { expect, it } from 'vitest';

import {
  FormulaDate,
  FormulaError,
  formulaFunctions,
  getFormulaFieldIds,
  mapFormulaFields,
  parseFormula,
  readFormulaResult,
  runFormula,
  type FormulaResultType,
  type FormulaValue,
} from './formulas';

const row: Record<string, FormulaValue> = {
  price: 19.99,
  count: 3,
  none: null,
  title: 'Dune',
  done: true,
  start: FormulaDate.read('2026-01-30T00:00:00.000Z'),
  end: FormulaDate.read('2026-03-01T00:00:00.000Z'),
  open: FormulaDate.read(null),
};
const run = (text: string, type?: FormulaResultType) => {
  try {
    const value = runFormula(parseFormula(text), (id) => {
      if (!Object.hasOwn(row, id)) throw new FormulaError('field');
      return row[id]!;
    });
    const guess =
      typeof value === 'number'
        ? 'number'
        : typeof value === 'boolean'
          ? 'boolean'
          : value instanceof FormulaDate
            ? 'date'
            : 'text';
    return readFormulaResult(value, type ?? guess);
  } catch (error) {
    if (error instanceof FormulaError) return '!' + error.code;
    throw error;
  }
};

it.each<[string, unknown]>([
  ['1 + 2 * 3', 7],
  ['(1 + 2) * 3', 9],
  ['10 - 4 - 3', 3],
  ['-[count] + 1', -2],
  ['2 - -3', 5],
  ['.5 * 4', 2],
  ['0.1 + 0.2', 0.3],
  ['0.1 + 0.2 = 0.3', true],
  ['[price] * [count]', 59.97],
  ['1 / 3', 0.333333333333333],
  ['[none] + 1', 1],
  ['1 / [none]', '!zero'],
  ['[title] + 1', '!type'],
  ['[done] + 1', '!type'],
  ['[gone]', '!field'],
  ['ROUND(1.005, 2)', 1.01],
  ['ROUND(-2.5, 0)', -3],
  ['ROUND(1234, -2)', 1200],
  ['ROUND(0.0000001, 2)', 0],
  ['ROUND(0.00000123, 7)', 0.0000012],
  ['ROUND(1, 99)', '!number'],
  ['INT(-1.5)', -2],
  ['INT(0.29 * 100)', 29],
  ['ABS(-4)', 4],
  ['MIN(3, [none], 2)', 2],
  ['MAX(-3, [none])', -3],
  ['MAX([none])', null],
])('calculates %s', (text, result) => {
  expect(run(text)).toBe(result);
});

it.each<[string, unknown]>([
  ['"a" & 1 & TRUE', 'a1TRUE'],
  ['"a ""b""" & [none]', 'a "b"'],
  ['[price] * 3 & " EUR"', '59.97 EUR'],
  ['[title] = "dune"', true],
  ['[none] = ""', true],
  ['[none] = 0', true],
  ['[title] = 1', '!type'],
  ['LEN("日本語")', 3],
  ['IF([count] > 2, "many", "few")', 'many'],
  ['IF([none], 1)', null],
  ['IF([count], 1, 2)', '!type'],
  ['IFS([count] = 1, "one", [count] = 3, "three")', 'three'],
  ['IFS([count] = 1, "one")', null],
  ['if(and([done], not([count] = 4)), 1, 2)', 1],
  ['OR(FALSE, [none])', false],
  ['ISBLANK([none])', true],
  ['ISBLANK([open])', true],
  ['ISBLANK(0)', false],
  ['IFERROR(1 / 0, "-")', '-'],
  ['IF(TRUE, 1, 1 / 0)', 1],
])('decides %s', (text, result) => {
  expect(run(text)).toBe(result);
});

it.each<[string, unknown]>([
  ['[end] - [start]', 30],
  ['DAYS([start], [end])', -30],
  ['[end] - [open]', null],
  ['[start] + 7', '2026-02-06'],
  ['7 + [start]', '2026-02-06'],
  ['[end] - 1', '2026-02-28'],
  ['[open] + 7', null],
  ['[start] + [end]', '!type'],
  ['1 - [start]', '!type'],
  ['EDATE([start], 1)', '2026-02-28'],
  ['EDATE([end], -13)', '2025-02-01'],
  ['DATE(2026, 14, 1)', '2027-02-01'],
  ['DATE(26, 1, 1)', '!number'],
  ['[start] + 99999999', '!number'],
  ['[start] < [end]', true],
  // Without a date it is not late, and not early either.
  ['[open] < [end]', false],
  ['[open] >= [end]', false],
  ['[open] <> [end]', true],
  ['MAX([start], [open], [end])', '2026-03-01'],
  ['YEAR([end]) * 100 + MONTH([end])', 202603],
  ['DAY([open])', null],
  ['WEEKDAY(DATE(2026, 1, 4))', 1],
  ['WEEKDAY(DATE(2026, 1, 4), 2)', 7],
  ['WEEKDAY(DATE(2026, 1, 5), 2)', 1],
  ['WEEKDAY([open], 2)', null],
  ['EXACT("a", "A")', false],
  ['EXACT("a", "a")', true],
  ['"Due " & [end]', 'Due 2026-03-01'],
])('works with dates in %s', (text, result) => {
  expect(run(text)).toBe(result);
});

it('gives only the kind of value the field is meant to have', () => {
  expect(run('1 + 1', 'text')).toBe('2');
  expect(run('""', 'text')).toBeNull();
  expect(run('"1"', 'number')).toBe('!type');
  expect(run('[done]', 'number')).toBe('!type');
  expect(run('1', 'date')).toBe('!type');
  expect(run('1', 'boolean')).toBe('!type');
  expect(run('[open]', 'number')).toBeNull();
});

it.each([
  '',
  '1 +',
  '1 2',
  '(1',
  '1)',
  'IF(1)',
  'IFS(TRUE, 1, FALSE)',
  'ROUND(1)',
  '"open',
  '[',
  'Tasks.Hours',
  '1;2',
  '('.repeat(60) + '1' + ')'.repeat(60),
  '1+'.repeat(1000) + '1',
])('does not take %s for a formula', (text) => {
  expect(run(text)).toBe('!syntax');
});

it.each(['NOW()', 'TODAY()', 'SUM(1)', 'constructor(1)', 'x'])(
  'has no function for %s',
  (text) => {
    expect(run(text)).toBe('!function');
  }
);

it('takes a long chain without running out of room', () => {
  expect(run('1' + '+1'.repeat(499))).toBe(500);
  expect(run('0&' + '"aaaaaaaaaa"&'.repeat(70) + '1')).toHaveLength(702);
});

it('names the fields it reads, but none that a text mentions', () => {
  const text = 'IF([a] > 1, "[b]" & [c], -[a])';
  expect(getFormulaFieldIds(parseFormula(text))).toEqual(['a', 'c']);
  expect(mapFormulaFields(text, (id) => id + '1')).toBe(
    'IF([a1] > 1, "[b]" & [c1], -[a1])'
  );
});

it('describes every function', () => {
  for (const [args, gives, min, max] of Object.values(formulaFunctions)) {
    expect(args && gives).toBeTruthy();
    expect(min).toBeLessThanOrEqual(max);
  }
});
