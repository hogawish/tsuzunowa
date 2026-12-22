// Added: the comparison rules for ordering by select and multi-select.
import { describe, expect, it } from 'vitest';

import {
  DatabaseViewSortAttributes,
  FieldAttributes,
  FieldValue,
  SelectOptionAttributes,
} from '@colanode/core';
import {
  SortableRecord,
  buildOptionRanks,
  buildRecordComparator,
  getOptionSortRank,
  needsInMemorySorting,
} from './record-sorting';

// Modelled on the column the Notion behaviour was measured against: the
// option named 99 is defined before the one named 98, so defined order and
// name order disagree.
const options: Record<string, SelectOptionAttributes> = {
  now: { id: 'now', name: '01_Now', color: 'gray', index: 'a0' },
  next: { id: 'next', name: '03_Next Up', color: 'gray', index: 'a1' },
  pending: {
    id: 'pending',
    name: '99_Pending or Waiting',
    color: 'gray',
    index: 'a2',
  },
  returned: {
    id: 'returned',
    name: '98_Return From Task',
    color: 'gray',
    index: 'a3',
  },
};

const selectField: FieldAttributes = {
  id: 'action',
  type: 'select',
  name: 'Action Order',
  index: 'f0',
  options,
};

const multiSelectField: FieldAttributes = {
  id: 'places',
  type: 'multi_select',
  name: 'Place tags',
  index: 'f1',
  options,
};

const textField: FieldAttributes = {
  id: 'note',
  type: 'text',
  name: 'Note',
  index: 'f2',
};

const record = (
  id: string,
  fields: Record<string, FieldValue | undefined> = {}
): SortableRecord =>
  ({
    id,
    name: id,
    createdAt: '2026-01-01T00:00:00.000Z',
    createdBy: 'user',
    updatedAt: null,
    updatedBy: null,
    fields,
  }) as SortableRecord;

const select = (optionId: string): FieldValue => ({
  type: 'string',
  value: optionId,
});

const tags = (optionIds: string[]): FieldValue => ({
  type: 'string_array',
  value: optionIds,
});

const sort = (
  fieldId: string,
  direction: 'asc' | 'desc'
): DatabaseViewSortAttributes => ({ id: fieldId, fieldId, direction });

const fieldsById: Record<string, FieldAttributes> = {
  [selectField.id]: selectField,
  [multiSelectField.id]: multiSelectField,
  [textField.id]: textField,
};

const order = (
  records: SortableRecord[],
  sorts: DatabaseViewSortAttributes[]
): string[] =>
  [...records].sort(buildRecordComparator(sorts, fieldsById)).map((r) => r.id);

describe('buildOptionRanks', () => {
  it('ranks options by their defined order, not by name', () => {
    const ranks = buildOptionRanks(options);
    expect([...ranks.entries()]).toEqual([
      ['now', 0],
      ['next', 1],
      ['pending', 2],
      ['returned', 3],
    ]);
  });

  it('is empty when the field has no options', () => {
    expect(buildOptionRanks(undefined).size).toBe(0);
  });
});

describe('getOptionSortRank', () => {
  const ranks = buildOptionRanks(options);

  it('reads the rank of a select cell', () => {
    expect(getOptionSortRank(select('pending'), ranks)).toBe(2);
  });

  it('compares a tagged cell by the first tag as stored', () => {
    expect(getOptionSortRank(tags(['returned', 'now']), ranks)).toBe(3);
  });

  it('treats a missing or empty cell as empty', () => {
    expect(getOptionSortRank(undefined, ranks)).toBeNull();
    expect(getOptionSortRank(select(''), ranks)).toBeNull();
    expect(getOptionSortRank(tags([]), ranks)).toBeNull();
  });

  it('treats an id with no option behind it as empty', () => {
    expect(getOptionSortRank(select('deleted'), ranks)).toBeNull();
  });
});

describe('needsInMemorySorting', () => {
  it('is true for select and multi-select columns', () => {
    expect(needsInMemorySorting([sort('action', 'asc')], fieldsById)).toBe(
      true
    );
    expect(needsInMemorySorting([sort('places', 'asc')], fieldsById)).toBe(
      true
    );
  });

  it('is false for the columns the query engine can order', () => {
    expect(needsInMemorySorting([sort('note', 'asc')], fieldsById)).toBe(false);
    expect(needsInMemorySorting([], fieldsById)).toBe(false);
    expect(needsInMemorySorting([sort('gone', 'asc')], fieldsById)).toBe(false);
  });
});

describe('ordering by a select column', () => {
  const records = [
    record('b', { action: select('returned') }),
    record('a', { action: select('now') }),
    record('c', { action: select('pending') }),
  ];

  it('ascends in the order the options are defined', () => {
    expect(order(records, [sort('action', 'asc')])).toEqual(['a', 'c', 'b']);
  });

  it('descends in the reverse of that order', () => {
    expect(order(records, [sort('action', 'desc')])).toEqual(['b', 'c', 'a']);
  });

  it('puts the last-defined option first when descending, not the last name', () => {
    // 98_Return From Task is defined after 99_Pending or Waiting, so it leads
    // a descending sort even though "99" > "98" by name.
    const [first] = order(records, [sort('action', 'desc')]);
    expect(first).toBe('b');
  });
});

describe('ordering by a multi-select column', () => {
  it('uses the first tag only, so one tag and several mix freely', () => {
    const records = [
      record('two-tags-late', { places: tags(['pending', 'now']) }),
      record('one-tag-early', { places: tags(['now']) }),
      record('two-tags-early', { places: tags(['next', 'returned']) }),
    ];

    expect(order(records, [sort('places', 'asc')])).toEqual([
      'one-tag-early',
      'two-tags-early',
      'two-tags-late',
    ]);
  });

  it('ignores the tags after the first when they would change the order', () => {
    const records = [
      record('a', { places: tags(['now', 'returned']) }),
      record('b', { places: tags(['now', 'next']) }),
    ];

    // Both lead with the same tag, so neither comes first on the tags: the
    // record id is the only thing left to break the tie.
    expect(order(records, [sort('places', 'asc')])).toEqual(['a', 'b']);
    expect(order(records, [sort('places', 'desc')])).toEqual(['a', 'b']);
  });
});

describe('empty cells', () => {
  const records = [
    record('empty'),
    record('late', { action: select('returned') }),
    record('early', { action: select('now') }),
  ];

  it('go last when ascending', () => {
    expect(order(records, [sort('action', 'asc')])).toEqual([
      'early',
      'late',
      'empty',
    ]);
  });

  it('go last when descending too', () => {
    expect(order(records, [sort('action', 'desc')])).toEqual([
      'late',
      'early',
      'empty',
    ]);
  });

  it('stay first for the column types we did not change', () => {
    const notes = [
      record('filled', { note: { type: 'text', value: 'a note' } }),
      record('blank'),
    ];

    expect(order(notes, [sort('note', 'asc')])).toEqual(['blank', 'filled']);
    expect(order(notes, [sort('note', 'desc')])).toEqual(['blank', 'filled']);
  });
});

describe('several sorts together', () => {
  it('applies the later keys inside the ties of the earlier ones', () => {
    const records = [
      record('a', {
        action: select('now'),
        note: { type: 'text', value: 'zebra' },
      }),
      record('b', {
        action: select('now'),
        note: { type: 'text', value: 'apple' },
      }),
      record('c', {
        action: select('returned'),
        note: { type: 'text', value: 'apple' },
      }),
    ];

    expect(order(records, [sort('action', 'asc'), sort('note', 'asc')])).toEqual(
      ['b', 'a', 'c']
    );
  });

  it('falls back to the record id so the order never wobbles', () => {
    const records = [record('b'), record('a')];
    expect(order(records, [sort('action', 'asc')])).toEqual(['a', 'b']);
  });
});
