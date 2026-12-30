// Added in the Tsuzunowa fork.
import { describe, expect, it } from 'vitest';

import type {
  DatabaseViewFilterAttributes,
  FieldAttributes,
  FieldType,
} from '@colanode/core';
import {
  generateFieldValuesFromFilters,
  getInitialFilter,
  readFilters,
} from '@colanode/ui/lib/databases';

const fieldOf = (type: FieldType) =>
  ({ id: 'x', type, name: 'X', index: 'a0' }) as FieldAttributes;
const initial = (type: FieldType) => getInitialFilter('x', [fieldOf(type)]);
const read = (type: FieldType, operator: string, value: unknown) =>
  readFilters(
    {
      f: { id: 'f', type: 'field', fieldId: 'x', operator, value },
    } as Record<string, DatabaseViewFilterAttributes>,
    [fieldOf(type)]
  ).f;

describe('a filter nobody has touched', () => {
  it.each([
    'relation',
    'collaborator',
    'created_by',
    'updated_by',
    'select',
    'multi_select',
    'file',
  ] as const)('starts with an empty list for %s', (type) => {
    expect(initial(type)).toEqual({
      operator: 'is_in',
      value: [],
    });
    const empty = { operator: 'is_in', value: [] };
    expect(read(type, 'equals', '')).toMatchObject(empty);
    expect(read(type, 'is_in', '')).toMatchObject(empty);
  });

  it.each([
    ['text', 'contains'],
    ['number', 'is_equal_to'],
    ['email', 'is_equal_to'],
    ['phone', 'is_equal_to'],
    ['url', 'is_equal_to'],
    ['date', 'is_equal_to'],
    ['created_at', 'is_equal_to'],
    ['updated_at', 'is_equal_to'],
  ] as const)('waits for a value for %s', (type, operator) => {
    expect(initial(type)).toEqual({ operator, value: null });
    expect(read(type, 'equals', '')).toMatchObject({ operator, value: null });
    expect(read(type, 'equals', 'a')).toMatchObject({ operator, value: 'a' });
  });

  it.each(['date', 'text', 'number', 'relation', 'select'] as const)(
    'gives a new row no value for %s',
    (type) => {
      const field = {
        id: 'x',
        type,
        name: 'X',
        index: 'a0',
      } as FieldAttributes;
      expect(
        generateFieldValuesFromFilters(
          [field],
          [
            {
              id: 'x',
              type: 'field',
              fieldId: 'x',
              ...initial(type),
            },
          ],
          'user'
        )
      ).toEqual({});
    }
  );

  it('starts as checked for a yes or no field, and leaves a saved one alone', () => {
    expect(initial('boolean').operator).toBe('is_true');
    expect(read('boolean', 'equals', '')).toMatchObject({
      operator: 'equals',
      value: '',
    });
  });
});

it('leaves complete filters as they were saved', () => {
  expect(read('relation', 'is_not_in', ['a'])).toMatchObject({
    operator: 'is_not_in',
    value: ['a'],
  });
  expect(read('text', 'starts_with', 'a')).toMatchObject({
    operator: 'starts_with',
    value: 'a',
  });
});

it('reads the filters of a group too', () => {
  const child = { id: 'c', type: 'field' as const, fieldId: 'x' };
  const group = { id: 'g', type: 'group' as const, operator: 'or' as const };
  expect(
    readFilters(
      {
        g: {
          ...group,
          filters: [{ ...child, operator: 'equals', value: ['a'] }],
        },
      },
      [fieldOf('relation')]
    )
  ).toEqual({
    g: { ...group, filters: [{ ...child, operator: 'is_in', value: ['a'] }] },
  });
});
