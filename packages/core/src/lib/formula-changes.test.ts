import { expect, it } from 'vitest';

import type { ConvertibleField } from './field-conversion';
import { compareFormulas } from './formula-changes';
import type { FieldAttributes } from '../registry/nodes/field';
import type { FieldValue } from '../registry/nodes/field-value';

const price = { id: 'price', type: 'text', name: 'Price', index: 'a0' };
const amount = {
  ...price,
  id: 'amount',
  type: 'number',
  previous: [{ id: 'price', type: 'text' }],
};
const formula = (id: string, expression: string, resultType = 'number') => ({
  id,
  type: 'rollup',
  name: id,
  index: 'a1',
  expression,
  resultType,
});
const byId = (...fields: { id: string }[]) =>
  Object.fromEntries(fields.map((field) => [field.id, field])) as Record<
    string,
    FieldAttributes
  >;
const row = (fields: Record<string, FieldValue> = {}) => ({
  name: 'Row',
  fields,
});
const text = (value: string): FieldValue => ({ type: 'text', value });
const number = (value: number): FieldValue => ({ type: 'number', value });

it('counts the rows in which a formula shows something else', () => {
  const change = compareFormulas(
    {
      rootId: 'space',
      fields: byId(
        price,
        formula('label', '[price] & "!"', 'text'),
        formula('length', 'LEN([label])'),
        formula('double', '[price] * 2'),
        formula('other', '1 + 1')
      ),
    },
    price as ConvertibleField,
    amount as ConvertibleField,
    () => null
  );
  change.addRow(row({ price: text('12') }), number(12), {});
  change.addRow(row({ price: text('007') }), number(7), {});
  change.addRow(row({ price: text('12 yen') }), undefined, {});
  change.addRow(row(), undefined, {});
  expect(change.formulas).toEqual([
    { name: 'label', errors: 1, changed: 1, stops: false },
    { name: 'length', errors: 1, changed: 1, stops: false },
    { name: 'double', errors: 1, changed: 2, stops: false },
  ]);
});

it('knows when a rollup behind a formula cannot add the column up any more', () => {
  const fields = byId(
    amount,
    { ...price, id: 'rows', type: 'relation', databaseId: 'self' } as never,
    {
      ...price,
      id: 'sum',
      type: 'rollup',
      relationFieldId: 'rows',
      targetFieldId: 'amount',
      aggregation: 'sum',
    } as never,
    formula('share', '[amount] / [sum]')
  );
  const database = { type: 'database', rootId: 'space', fields };
  const change = compareFormulas(
    database,
    amount as ConvertibleField,
    price as ConvertibleField,
    () => database
  );
  change.addRow(row({ amount: number(1) }), text('1'), {});
  expect(change.formulas).toEqual([
    { name: 'share', errors: 0, changed: 0, stops: true },
  ]);
  // Nobody is told of a formula over rows they cannot open.
  const hidden = compareFormulas(
    database,
    amount as ConvertibleField,
    price as ConvertibleField,
    () => null
  );
  expect(hidden.formulas).toEqual([]);
});
