import { expect, it } from 'vitest';

import {
  computeRollup,
  getErrorText,
  getRelatedIds,
  getRollupKey,
  getRollupSource,
  readRollupAnswer,
  readRollupCells,
} from './rollups';
import type {
  FieldAttributes,
  RollupFieldAttributes,
} from '../registry/nodes/field';

const relation = {
  id: 'rel',
  type: 'relation',
  name: 'Tasks',
  index: 'a0',
  databaseId: 'tasks',
} as FieldAttributes;
const rollup = (settings: Partial<RollupFieldAttributes>) =>
  getRollupSource(
    { id: 'r', type: 'rollup', name: 'R', index: 'a1', ...settings },
    {
      rel: relation,
      text: { ...relation, id: 'text', type: 'text' } as FieldAttributes,
    }
  );

it('shows an empty result where there is no number, and never a zero', () => {
  expect(computeRollup('average', [undefined])).toBeNull();
  expect(computeRollup('min', [])).toBeNull();
  expect(computeRollup('sum', [])).toBe(0);
  expect(computeRollup('count', [undefined, 3])).toBe(2);
  expect(computeRollup('average', [undefined, 1, 2])).toBe(1.5);
  expect(computeRollup('max', [-3, undefined, -1])).toBe(-1);
});

it('does not show the trace of adding fractions', () => {
  expect(computeRollup('sum', [0.1, 0.2])).toBe(0.3);
});

it('counts a row that a relation names twice only once', () => {
  expect(
    getRelatedIds({ type: 'string_array', value: ['a', 'a', 'b'] })
  ).toEqual(['a', 'b']);
});

it('takes settings that are missing or lead nowhere as not set up', () => {
  expect(rollup({})).toBeNull();
  expect(rollup({ relationFieldId: 'gone', aggregation: 'count' })).toBeNull();
  expect(rollup({ relationFieldId: 'text', aggregation: 'count' })).toBeNull();
  expect(rollup({ relationFieldId: 'rel', aggregation: 'sum' })).toBeNull();
  // What a later version may add.
  expect(
    rollup({
      relationFieldId: 'rel',
      targetFieldId: 'n',
      aggregation: 'median',
    })
  ).toBeNull();
  expect(
    rollup({ relationFieldId: 'rel', aggregation: 'count' })
  ).toMatchObject({ databaseId: 'tasks' });
});

it('tells a result that is out of date from a current one', () => {
  const source = rollup({ relationFieldId: 'rel', aggregation: 'count' })!;
  const read = (changed: string[], key = getRollupKey(source)) =>
    readRollupCells(
      new Map([
        ['r', { key: getRollupKey(source), rollups: [source], rollup: source }],
      ]),
      'projects',
      { id: 'p', fields: { rel: { type: 'string_array', value: ['a'] } } },
      { r: [key, 1] },
      (id) => changed.includes(id)
    ).r;
  expect(read([])).toEqual({ value: 1, isCalculating: false });
  for (const id of ['p', 'a', 'projects', 'tasks'])
    expect(read([id])).toEqual({ value: 1, isCalculating: true });
  expect(read(['b'])!.isCalculating).toBe(false);
  // Worked out from other settings, it says nothing about these.
  expect(read([], 'old')).toEqual({ value: null, isCalculating: true });
});

it('writes no number where a result is not ready', () => {
  const settings = {
    aggregation: 'sum',
    relationFieldId: 'rel',
    targetFieldId: 'n',
  } as const;
  expect(readRollupAnswer({ status: 'calculating', ...settings })).toBe(
    'Calculating'
  );
  expect(readRollupAnswer({ status: 'ready', value: 0, ...settings })).toBe(0);
  expect(readRollupAnswer(undefined)).toBeUndefined();
});

it('writes an error as one, also one that a later version has', () => {
  const settings = { expression: '1 / 0', resultType: 'number' } as const;
  expect(
    readRollupAnswer({ status: 'error', error: 'Error: x', ...settings })
  ).toBe('Error: x');
  expect(getErrorText({ error: 'zero' })).toBe('Error: Division by zero');
  expect(getErrorText({ error: 'later' })).toBe('Error: later');
});
