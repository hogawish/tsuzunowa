import { describe, expect, it } from 'vitest';

import { mergeEdit } from './merge-edit';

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

  it('lets the later write win where both changed the same column', () => {
    const mine = { type: 'text', value: 'mine' };
    expect(
      merged(
        { fields: { note: { type: 'text', value: 'theirs' } } },
        { fields: { ...before.fields, note: mine } }
      ).fields
    ).toEqual({ note: mine });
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

  it('writes a list as a whole', () => {
    expect(
      mergeEdit(
        { rows: ['a', 'b', 'c'], name: 'theirs' },
        { rows: ['a', 'b'], name: 'view' },
        { rows: ['a'], name: 'view' }
      )
    ).toEqual({ rows: ['a'], name: 'theirs' });
  });
});
