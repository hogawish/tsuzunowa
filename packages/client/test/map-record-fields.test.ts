import { describe, expect, it } from 'vitest';

import type { FieldAttributes, FieldValue } from '@colanode/core';

import { mapRecordFields } from '../src/lib/map-record-fields';

const columns = (...fields: FieldAttributes[]) =>
  Object.fromEntries(fields.map((field) => [field.id, field]));

const text = (id: string, name: string): FieldAttributes => ({
  id,
  type: 'text',
  name,
  index: id,
});

const relation = (
  id: string,
  name: string,
  databaseId: string
): FieldAttributes => ({ id, type: 'relation', name, index: id, databaseId });

const choice = (
  id: string,
  name: string,
  options: Record<string, string>,
  type: 'select' | 'multi_select' = 'select'
): FieldAttributes => ({
  id,
  type,
  name,
  index: id,
  options: Object.fromEntries(
    Object.entries(options).map(([optionId, optionName]) => [
      optionId,
      { id: optionId, name: optionName, color: 'gray', index: optionId },
    ])
  ),
});

const value = (item: string): FieldValue => ({ type: 'string', value: item });
const list = (...items: string[]): FieldValue => ({
  type: 'string_array',
  value: items,
});

describe('mapRecordFields: columns', () => {
  it('names a column that shows a value from before its type changed', () => {
    const price: FieldAttributes = {
      id: 'amount',
      type: 'number',
      name: 'Price',
      index: 'a',
      previous: [{ id: 'price', type: 'text' }],
    };
    const target: FieldAttributes = {
      id: 'other',
      type: 'number',
      name: 'Price',
      index: 'a',
    };
    expect(
      mapRecordFields(
        { price: { type: 'text', value: 'about 5' } },
        columns(price),
        columns(target)
      )
    ).toEqual({ fields: {}, skipped: ['Price'] });
  });

  it('fills the one column with the same name and type', () => {
    expect(
      mapRecordFields(
        { a: value('Pear') },
        columns(text('a', 'Fruit')),
        columns(choice('x', 'Fruit', {}), text('y', ' Fruit '))
      )
    ).toEqual({ fields: { y: value('Pear') }, skipped: [] });
  });

  it('leaves a value out when two columns here have its name', () => {
    expect(
      mapRecordFields(
        { a: value('Pear') },
        columns(text('a', 'Fruit')),
        columns(text('x', 'Fruit'), text('y', 'Fruit'))
      )
    ).toEqual({ fields: {}, skipped: ['Fruit'] });
  });

  it('leaves values out when two columns of the source share a name', () => {
    expect(
      mapRecordFields(
        { a: value('Pear'), b: value('Plum') },
        columns(text('a', 'Fruit'), text('b', 'Fruit')),
        columns(text('x', 'Fruit'))
      )
    ).toEqual({ fields: {}, skipped: ['Fruit', 'Fruit'] });
  });

  it('counts a namesake in the source that this row leaves empty', () => {
    expect(
      mapRecordFields(
        { a: value(''), b: value('Plum') },
        columns(text('a', 'Fruit'), text('b', 'Fruit')),
        columns(text('x', 'Fruit'))
      )
    ).toEqual({ fields: {}, skipped: ['Fruit'] });
  });

  it('takes a column with the same id as the same one', () => {
    expect(
      mapRecordFields(
        { a: value('Pear'), b: value('Plum') },
        columns(text('a', 'Fruit'), text('b', 'Fruit')),
        columns(text('b', 'Fruit'), text('a', 'Renamed'))
      )
    ).toEqual({
      fields: { a: value('Pear'), b: value('Plum') },
      skipped: [],
    });
  });

  it('never gives a column to a namesake when its own id is in the source', () => {
    expect(
      mapRecordFields(
        { b: value('Plum'), a: value('Pear') },
        columns(text('a', 'Old name'), text('b', 'Fruit')),
        columns(text('a', 'Fruit'))
      )
    ).toEqual({ fields: { a: value('Pear') }, skipped: ['Fruit'] });
  });

  it('tells relations with one name apart by the database behind them', () => {
    expect(
      mapRecordFields(
        { a: list('row') },
        columns(relation('a', 'Basket', 'db-2')),
        columns(
          relation('x', 'Basket', 'db-1'),
          relation('y', 'Basket', 'db-2')
        )
      )
    ).toEqual({ fields: { y: list('row') }, skipped: [] });
    expect(
      mapRecordFields(
        { a: list('row') },
        columns(relation('a', 'Basket', 'db-2')),
        columns(relation('x', 'Basket', 'db-1'))
      )
    ).toEqual({ fields: {}, skipped: ['Basket'] });
  });
});

describe('mapRecordFields: options', () => {
  it('leaves an option out when two here have its name', () => {
    expect(
      mapRecordFields(
        { a: value('red') },
        columns(choice('a', 'Colour', { red: 'Red' })),
        columns(choice('x', 'Colour', { r1: 'Red', r2: 'Red' }))
      )
    ).toEqual({ fields: {}, skipped: ['Colour'] });
  });

  it('leaves an option out when two of the source have its name', () => {
    expect(
      mapRecordFields(
        { a: value('red') },
        columns(choice('a', 'Colour', { red: 'Red', other: 'Red' })),
        columns(choice('x', 'Colour', { r1: 'Red' }))
      )
    ).toEqual({ fields: {}, skipped: ['Colour'] });
  });

  it('keeps the options that are clear and names the column for the rest', () => {
    expect(
      mapRecordFields(
        { a: list('red', 'blue') },
        columns(
          choice('a', 'Colour', { red: 'Red', blue: 'Blue' }, 'multi_select')
        ),
        columns(
          choice(
            'x',
            'Colour',
            { r1: 'Red', r2: 'Red', b1: 'Blue' },
            'multi_select'
          )
        )
      )
    ).toEqual({ fields: { x: list('b1') }, skipped: ['Colour'] });
  });

  it('takes an option with the same id as the same one', () => {
    expect(
      mapRecordFields(
        { a: value('red') },
        columns(choice('a', 'Colour', { red: 'Red' })),
        columns(choice('x', 'Colour', { r1: 'Red', red: 'Red' }))
      )
    ).toEqual({ fields: { x: value('red') }, skipped: [] });
  });
});
