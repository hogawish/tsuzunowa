import { expect, it } from 'vitest';

import {
  getFieldKind,
  getFormulaLabels,
  getShownType,
  readWrittenFormula,
  showFormula,
} from './formula-fields';
import { FormulaError } from './formulas';
import { calculateFormula, sortRollups, type StoredResults } from './rollups';
import type { FieldAttributes } from '../registry/nodes/field';
import type { FieldValue } from '../registry/nodes/field-value';

type Fields = Record<string, FieldAttributes>;

const byId = (...fields: object[]) =>
  Object.fromEntries(
    fields.map((field, index) => [
      (field as FieldAttributes).id,
      { name: (field as FieldAttributes).id, index: `a${index}`, ...field },
    ])
  ) as Fields;
const formula = (id: string, expression: string, resultType = 'number') => ({
  id,
  type: 'rollup',
  expression,
  resultType,
});
const relation = { id: 'tasks', type: 'relation', databaseId: 'taskDb' };
const total = {
  id: 'total',
  type: 'rollup',
  relationFieldId: 'tasks',
  targetFieldId: 'hours',
  aggregation: 'sum',
};
const status = (name = 'Done') => ({
  id: 'status',
  type: 'select',
  options: { o1: { id: 'o1', name, color: 'red', index: 'a0' } },
});
const taskDb = {
  type: 'database',
  rootId: 'space',
  fields: byId({ id: 'hours', type: 'number' }),
};
const sort = (fields: Fields, target: typeof taskDb | null = taskDb) =>
  sortRollups({ rootId: 'space', fields }, () => target);

/** Works out a row the way the server does. */
const calculate = (
  fields: Fields,
  values: Record<string, FieldValue> = {},
  rollups: StoredResults = {}
) => {
  const results = { ...rollups };
  for (const [id, { key, formula }] of sort(fields).sources)
    if (formula)
      results[id] = [
        key,
        calculateFormula(
          formula,
          fields,
          { name: 'Row', fields: values },
          results
        ),
      ];
  return Object.fromEntries(
    Object.entries(results).map(([id, [, value]]) => [id, value])
  );
};
const keysOf = (fields: Fields) =>
  Object.fromEntries(
    [...sort(fields).sources].map(([id, { key }]) => [id, key])
  );

it('reads every kind of field that a formula can use', () => {
  const fields = byId(
    { id: 'n', type: 'number' },
    { id: 'd', type: 'date' },
    { id: 'b', type: 'boolean' },
    { id: 't', type: 'text' },
    status(),
    formula('all', '[name] & [n] & [d] & [b] & [t] & [status]', 'text'),
    formula('month', 'EDATE([d], 1)', 'date'),
    formula('after', '[month] - [d]')
  );
  expect(
    calculate(fields, {
      n: { type: 'number', value: 2 },
      d: { type: 'string', value: '2026-01-05T00:00:00.000Z' },
      t: { type: 'text', value: '!' },
      status: { type: 'string', value: 'o1' },
    })
  ).toEqual({
    all: 'Row22026-01-05FALSE!Done',
    month: '2026-02-05',
    after: 31,
  });
  expect(calculate(fields)).toMatchObject({ month: null, after: null });
});

it('says so when a value was left behind by a change of type', () => {
  const fields = byId(
    { id: 'n', type: 'number', previous: [{ id: 'was', type: 'text' }] },
    formula('double', '[n] * 2'),
    formula('next', '[double] + 1'),
    formula('known', 'IFERROR([n], -1)')
  );
  const was = { type: 'text' as const, value: '12 yen' };
  const error = { error: 'unconverted' };
  expect(calculate(fields, { was })).toEqual({
    double: error,
    next: error,
    known: -1,
  });
  const entered = { was, n: { type: 'number' as const, value: 12 } };
  expect(calculate(fields, entered)).toMatchObject({ double: 24, next: 25 });
  expect(calculate(fields)).toMatchObject({ double: 0 });
});

it('reads other results in any order of the fields, and passes errors on', () => {
  const fields = byId(
    formula('c', '[b] + 1'),
    formula('b', '[a] * 2'),
    formula('a', '1 / [n]'),
    formula('safe', 'IFERROR([c], -1)'),
    { id: 'n', type: 'number' }
  );
  expect(calculate(fields, { n: { type: 'number', value: 4 } })).toMatchObject({
    c: 1.5,
    safe: 1.5,
  });
  expect(calculate(fields)).toEqual({
    a: { error: 'zero' },
    b: { error: 'zero' },
    c: { error: 'zero' },
    safe: -1,
  });
});

it('stops at a circle, whichever field comes first', () => {
  const circle = [
    formula('a', '[b]'),
    formula('b', '[c]'),
    formula('c', '[b]'),
    formula('alone', '[alone]'),
    formula('fine', '1'),
  ];
  const expected = {
    a: { error: 'cycle' },
    b: { error: 'cycle' },
    c: { error: 'cycle' },
    alone: { error: 'cycle' },
    fine: 1,
  };
  expect(calculate(byId(...circle))).toEqual(expected);
  expect(calculate(byId(...circle.reverse()))).toEqual(expected);
  expect(keysOf(byId(...circle))).toEqual(
    keysOf(byId(...[...circle].reverse()))
  );
});

it('says what is wrong with a formula that a later change broke', () => {
  expect(
    calculate(
      byId(relation, formula('gone', '[x] + 1'), formula('list', '[tasks]'))
    )
  ).toEqual({ gone: { error: 'field' }, list: { error: 'field' } });
  expect(calculate(byId(formula('new', 'LATER(1)')))).toEqual({
    new: { error: 'function' },
  });
});

it('knows results of other settings by their key', () => {
  const make = (
    expression = '[a] & [status]',
    resultType = 'text',
    a: object = { id: 'a', type: 'number' },
    option = 'Done'
  ) => keysOf(byId(a, status(option), formula('f', expression, resultType))).f;
  const key = make();
  expect(make()).toBe(key);
  for (const other of [
    make('[a]&[status]'),
    make(undefined, 'number'),
    make(undefined, undefined, { id: 'a', type: 'text' }),
    make(undefined, undefined, undefined, 'Finished'),
    make(undefined, undefined, formula('a', '1')),
  ])
    expect(other).not.toBe(key);
  expect(make(undefined, undefined, formula('a', '1'))).not.toBe(
    make(undefined, undefined, formula('a', '2'))
  );
});

it('is not available when a rollup behind it is not, however far', () => {
  const fields = byId(
    relation,
    total,
    formula('direct', '[total] + 1'),
    formula('far', '[direct] + 1'),
    formula('own', '1')
  );
  const open = sort(fields);
  expect(open.unavailable).toEqual([]);
  expect(open.sources.get('far')!.rollups).toEqual([
    open.sources.get('total')!.rollup,
  ]);
  const closed = sort(fields, null);
  expect([...closed.sources.keys()]).toEqual(['own']);
  expect(closed.unavailable.sort()).toEqual(['direct', 'far', 'total']);
  // Not set up, it has nothing to give either.
  expect(
    sort(byId({ id: 'r', type: 'rollup' }, formula('f', '[r]'))).unavailable
  ).toEqual(['f']);
});

it('is a formula whatever an earlier version set up on top of it', () => {
  const field = { ...byId(formula('f', '1'), relation).f!, ...total, id: 'f' };
  const { sources } = sort({ f: field as FieldAttributes, ...byId(relation) });
  expect(sources.get('f')).toMatchObject({ rollups: [] });
  expect(getFieldKind(field as FieldAttributes)).toBe('formula');
  expect(getShownType(byId(formula('d', '1', 'date')).d!)).toBe('date');
  expect(getShownType(byId(formula('d', '1', 'later')).d!)).toBe('text');
  expect(getShownType(byId(total).total!)).toBe('number');
});

it('writes the names of fields, and saves their ids', () => {
  const fields = byId(
    { id: 'f1', type: 'number', name: 'Price' },
    { id: 'f2', type: 'number', name: 'price' },
    { id: 'f3', type: 'text', name: 'Note [old]' },
    { id: 'f4', type: 'text', name: 'Deleted field' },
    { ...relation, name: 'Tasks' },
    { ...formula('f5', '[f1]'), name: 'Net' }
  );
  const labels = getFormulaLabels(Object.values(fields), 'Title');
  const text =
    'IF([Price] > [price (2)], [Note (old)] & "[Price]", [Title] & [Net])';
  const saved = 'IF([f1] > [f2], [f3] & "[Price]", [name] & [f5])';
  expect(readWrittenFormula(text, fields, labels)).toBe(saved);
  expect(showFormula(saved, labels)).toBe(text);

  const attempt = (written: string, id?: string) => {
    try {
      return readWrittenFormula(written, fields, labels, id);
    } catch (error) {
      if (error instanceof FormulaError) return [error.code, error.detail];
      throw error;
    }
  };
  expect(attempt('[Cost] + 1')).toEqual(['field', 'Cost']);
  expect(attempt('[Tasks]')).toEqual(['field', 'Tasks']);
  expect(attempt('SUM([Price])')).toEqual(['function', 'SUM']);
  expect(attempt('[Net] + 1', 'f5')).toEqual(['cycle', '']);
  expect(attempt('[Net] + 1', 'f1')).toEqual(['cycle', '']);
  expect(attempt('[Net] + 1')).toBe('[f5] + 1');
  // A field that is gone is not taken for one with that name.
  expect(attempt(showFormula('[lost] + 1', labels))).toEqual([
    'field',
    'Deleted field',
  ]);
});
