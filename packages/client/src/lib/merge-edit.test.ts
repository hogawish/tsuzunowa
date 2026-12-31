import { describe, expect, it } from 'vitest';

import { isStillBefore, mergeEdit, mergeFieldValue } from './merge-edit';

const before = {
  type: 'record',
  name: 'Row',
  avatar: null as string | null | undefined,
  fields: {
    note: { type: 'text', value: 'note' },
    tel: { type: 'string', value: '0' },
  } as Record<string, object>,
};
type Row = typeof before;

const merged = (theirs: Partial<Row>, mine: Partial<Row>) =>
  mergeEdit<Row>({ ...before, ...theirs }, before, { ...before, ...mine });

describe('one edit on top of what someone else changed meanwhile', () => {
  it('writes only the column that was edited', () => {
    const tel = { type: 'string', value: '1' };
    const note = { type: 'text', value: 'note!' };
    expect(
      merged(
        { fields: { ...before.fields, tel } },
        { fields: { ...before.fields, note } }
      ).fields
    ).toEqual({ note, tel });
  });

  it('keeps what they added and leaves out what they removed', () => {
    const extra = { type: 'number', value: 1 };
    const note = { type: 'text', value: 'note!' };
    expect(
      merged(
        { avatar: 'icon', fields: { note: before.fields.note!, extra } },
        { fields: { ...before.fields, note } }
      )
    ).toEqual({ ...before, avatar: 'icon', fields: { note, extra } });
  });

  it('clears the column that was cleared and no other', () => {
    const tel = { type: 'string', value: '1' };
    expect(
      merged(
        { fields: { ...before.fields, tel } },
        { fields: { tel: before.fields.tel! } }
      ).fields
    ).toEqual({ tel });
  });

  it('lets the later write win where a column holds one value', () => {
    const tel = { type: 'string', value: '2' };
    expect(
      merged(
        { fields: { tel: { type: 'string', value: '1' } } },
        { fields: { ...before.fields, tel } }
      ).fields
    ).toEqual({ tel });
  });

  it('keeps what both typed into a text and into the name', () => {
    const text = (value: string) => ({ note: { type: 'text', value } });
    expect(
      merged(
        { name: 'A Row', fields: text('A note') },
        { name: 'Row B', fields: { ...before.fields, ...text('note B') } }
      )
    ).toMatchObject({ name: 'A Row B', fields: text('A note B') });
  });

  it('leaves the names of other things to the later write', () => {
    const page = (name: string) => ({ type: 'page', name });
    expect(mergeEdit(page('A x'), page('x'), page('x B'))).toEqual(page('x B'));
  });

  it('does not mix values of two types', () => {
    const mine = { type: 'string_array', value: ['x'] };
    expect(
      merged(
        { fields: { note: { type: 'number', value: 1 } } },
        { fields: { note: mine } }
      ).fields.note
    ).toEqual(mine);
  });

  it('takes null and a missing value for the same', () => {
    expect(
      merged({ avatar: 'icon' }, { avatar: undefined, name: 'New' })
    ).toEqual({ ...before, avatar: 'icon', name: 'New' });
  });

  it.each([
    ['both add', ['x', 'b'], ['x'], ['x', 'a'], ['x', 'b', 'a']],
    ['both add the same', ['x', 'a'], ['x'], ['x', 'a'], ['x', 'a']],
    ['both add the first', ['b'], null, ['a'], ['b', 'a']],
    ['one takes out, one adds', ['x', 'y', 'b'], ['x', 'y'], ['y'], ['y', 'b']],
    ['both take out', ['y', 'z'], ['x', 'y', 'z'], ['x', 'y'], ['y']],
    ['one empties, one adds', ['x', 'b'], ['x'], null, ['b']],
    ['one empties, one takes out', ['y'], ['x', 'y'], null, null],
    ['one takes out, one empties', null, ['x', 'y'], ['y'], null],
    ['each takes out the other one', ['x'], ['x', 'y'], ['y'], null],
    ['the same, beside a new one', ['x', 'z'], ['x', 'y'], ['y'], ['z']],
    ['one empties, one adds first', null, ['x'], ['x', 'a'], ['a']],
    ['nobody else', ['x', 'y'], ['x', 'y'], ['y', 'x'], ['y', 'x']],
  ])('merges a cell with a list: %s', (_name, now, from, to, result) => {
    const cell = (value: string[] | null) =>
      value && { type: 'string_array' as const, value };
    expect(
      mergeFieldValue(cell(now) ?? undefined, cell(from), cell(to))
    ).toEqual(cell(result));
    const row = (value: string[] | null) => ({
      fields: value ? { tags: cell(value) } : {},
    });
    expect(mergeEdit(row(now), row(from), row(to))).toEqual(row(result));
  });

  it.each([
    ['each takes out the other half', 'a', 'ab', 'b', null],
    ['one takes out a part, one empties', null, 'ab', 'b', null],
    ['both write into an empty one', 'theirs', null, 'mine', 'mine'],
    ['one empties, one takes out a part', 'a', 'ab', null, null],
    ['one adds, one empties', 'a note', 'note', null, null],
    ['one empties, one adds', null, 'note', 'note b', 'note b'],
  ])('merges a cell with a text: %s', (_name, now, from, to, result) => {
    const cell = (value: string | null) =>
      value === null ? null : { type: 'text' as const, value };
    expect(
      mergeFieldValue(cell(now) ?? undefined, cell(from), cell(to))
    ).toEqual(cell(result));
    const row = (value: string | null) => ({
      fields: value === null ? {} : { note: cell(value) },
    });
    expect(mergeEdit(row(now), row(from), row(to))).toEqual(row(result));
  });

  it('keeps an empty value in the form somebody stored', () => {
    const cell = (value: string) => ({ type: 'text' as const, value });
    expect(mergeFieldValue(cell('a'), cell('ab'), cell(''))).toEqual(cell(''));
    expect(mergeFieldValue(cell(''), cell('ab'), cell('b'))).toEqual(cell(''));
  });

  it('writes any other list as a whole', () => {
    expect(
      mergeEdit(
        { rows: ['a', 'b', 'c'], name: 'theirs' },
        { rows: ['a', 'b'], name: 'view' },
        { rows: ['a'], name: 'view' }
      )
    ).toEqual({ rows: ['a'], name: 'theirs' });
  });
});

describe('whether an edit can still be made as it was', () => {
  const after = {
    ...before,
    fields: { ...before.fields, tel: { type: 'string', value: '1' } },
  };
  const now = (tel: object, name = 'Row') => ({
    ...before,
    name,
    fields: { ...before.fields, tel },
  });

  it.each([
    ['nothing else', before, true],
    ['others changed something else', now(before.fields.tel!, 'New'), true],
    ['it was made already', after, false],
    ['others changed the same', now({ type: 'string', value: '2' }), false],
    ['the cell is gone', { ...before, fields: {} }, false],
  ])('%s', (_name, current, expected) => {
    expect(isStillBefore(current, before, after)).toBe(expected);
  });
});
