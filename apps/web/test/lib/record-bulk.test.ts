import { describe, expect, it } from 'vitest';

import {
  changeRecordField,
  setRecordField,
} from '@colanode/client/lib/record-fields';
import type { RecordAttributes } from '@colanode/core';
import { bulkFieldValue } from '@colanode/ui/lib/record-bulk';

describe('record bulk field editing', () => {
  it('changes one field and preserves other fields and attributes from the latest record', () => {
    const record: RecordAttributes = {
      type: 'record',
      parentId: 'db',
      databaseId: 'db',
      name: 'Human title',
      fields: {
        note: { type: 'text', value: 'Human note' },
        status: { type: 'string', value: 'old' },
      },
    };
    const next = setRecordField(record, {
      databaseId: 'db',
      fieldId: 'status',
      before: null,
      value: { type: 'string', value: 'new' },
    });
    expect(next.fields.note).toEqual(record.fields.note);
    expect(next.name).toBe('Human title');
    expect(next.fields.status).toEqual({ type: 'string', value: 'new' });
    expect(record.fields.status).toEqual({ type: 'string', value: 'old' });
    const cleared = setRecordField(next, {
      databaseId: 'db',
      fieldId: 'status',
      before: null,
      value: null,
    });
    expect(cleared.fields.status).toBeUndefined();
    expect(cleared.fields.note).toEqual(record.fields.note);
    // What the cell held before the type of its column was changed goes too.
    const emptied = setRecordField(
      next,
      { databaseId: 'db', fieldId: 'status', before: null, value: null },
      {
        id: 'status',
        type: 'select',
        name: 'Status',
        index: 'a0',
        options: {
          a: { id: 'a', name: 'Human note', color: 'red', index: 'a0' },
        },
        previous: [{ id: 'note', type: 'text' }],
      }
    );
    expect(emptied.fields).toEqual({});
  });
  it('keeps an option added meanwhile, if it is told what was there before', () => {
    const list = (...value: string[]) => ({
      type: 'string_array' as const,
      value,
    });
    const move = (before?: ReturnType<typeof list>) =>
      setRecordField(
        {
          type: 'record',
          parentId: 'db',
          databaseId: 'db',
          name: 'Row',
          fields: { tags: list('todo', 'theirs') },
        },
        { databaseId: 'db', fieldId: 'tags', before, value: list('done') }
      ).fields.tags;
    expect(move(list('todo'))).toEqual(list('theirs', 'done'));
    expect(move()).toEqual(list('done'));
  });
  it('puts options in a cell or takes them out, and leaves the others', () => {
    const field = {
      id: 'tags',
      type: 'multi_select' as const,
      name: 'Tags',
      index: 'a0',
      options: {},
    };
    const change = (
      action: 'add' | 'remove',
      optionIds: string[],
      held?: string[]
    ) => {
      const row: RecordAttributes = {
        type: 'record',
        parentId: 'db',
        databaseId: 'db',
        name: 'Row',
        fields: held ? { tags: { type: 'string_array', value: held } } : {},
      };
      const next = changeRecordField(
        row,
        { action, optionIds },
        { databaseId: 'db', field, shown: null }
      );
      return next === row ? 'same' : next.fields.tags;
    };
    const list = (...value: string[]) => ({ type: 'string_array', value });
    expect(change('add', ['b', 'c'], ['a', 'b'])).toEqual(list('a', 'b', 'c'));
    expect(change('add', ['b'])).toEqual(list('b'));
    expect(change('add', ['a'], ['a', 'b'])).toBe('same');
    expect(change('remove', ['a', 'c'], ['a', 'b'])).toEqual(list('b'));
    expect(change('remove', ['a'], ['a'])).toBeUndefined();
    expect(change('remove', ['a'])).toBe('same');
  });
  it('leaves a cell alone that somebody else emptied first', () => {
    const row: RecordAttributes = {
      type: 'record',
      parentId: 'db',
      databaseId: 'db',
      name: 'Row',
      // From before the type of the column was changed.
      fields: { earlier: { type: 'text', value: 'Human note' } },
    };
    const clear = (before: { type: 'number'; value: number } | null) =>
      setRecordField(
        row,
        { databaseId: 'db', fieldId: 'count', before, value: null },
        {
          id: 'count',
          type: 'number',
          name: 'Count',
          index: 'a0',
          previous: [{ id: 'earlier', type: 'text' }],
        }
      ).fields;
    expect(clear({ type: 'number', value: 1 })).toEqual(row.fields);
    expect(clear(null)).toEqual({});
  });
  it('rejects a moved record instead of changing another database', () => {
    expect(() =>
      setRecordField(
        {
          type: 'record',
          parentId: 'other',
          databaseId: 'other',
          name: '',
          fields: {},
        },
        { databaseId: 'db', fieldId: 'x', before: null, value: null }
      )
    ).toThrow('no longer in this database');
  });
  it('uses native field values and validates numbers and select options', () => {
    const base = { id: 'field', name: 'Status', index: 'a0' };
    const select = {
      ...base,
      type: 'select' as const,
      options: {
        open: { id: 'open', name: 'Open', color: 'blue', index: 'a0' },
      },
    };
    expect(bulkFieldValue(select, 'open')).toEqual({
      type: 'string',
      value: 'open',
    });
    expect(() => bulkFieldValue(select, 'missing')).toThrow('Choose an option');
    expect(() => bulkFieldValue({ ...base, type: 'number' }, '')).toThrow(
      'valid number'
    );
    expect(bulkFieldValue({ ...base, type: 'number' }, '0')).toEqual({
      type: 'number',
      value: 0,
    });
    expect(bulkFieldValue({ ...base, type: 'boolean' }, 'false')).toEqual({
      type: 'boolean',
      value: false,
    });
    expect(() =>
      bulkFieldValue({ ...base, type: 'created_at' }, 'value')
    ).toThrow('cannot be edited');
  });
});
