import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  DatabaseViewLayout,
  FieldAttributes,
  FieldValue,
} from '@colanode/core';

import {
  mountDatabase,
  testRecord,
  testView,
  unmountDatabase,
} from '../helpers/database';

vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));

afterEach(unmountDatabase);

// A view sorted by options, or searched by name, gets its rows from the local
// database, which hears of a value only after it is saved. Each key has to go
// on from what was typed before it all the same.

const fields = [
  {
    id: 'state',
    type: 'select',
    name: 'State',
    index: 'a0',
    options: {
      draft: { id: 'draft', name: 'Draft', index: 'a0', color: 'gray' },
      done: { id: 'done', name: 'Done', index: 'a1', color: 'green' },
    },
  },
  { id: 'note', type: 'text', name: 'Note', index: 'a1' },
  { id: 'count', type: 'number', name: 'Count', index: 'a2' },
  { id: 'link', type: 'url', name: 'Link', index: 'a3' },
  { id: 'mail', type: 'email', name: 'Mail', index: 'a4' },
  { id: 'tel', type: 'phone', name: 'Tel', index: 'a5' },
] as FieldAttributes[];
const byState = { s: { id: 's', fieldId: 'state', direction: 'asc' } };

const row = (id: string, name: string, state: string, note: string) =>
  testRecord(id, name, {
    state: { type: 'string', value: state },
    note: { type: 'text', value: note },
    count: { type: 'number', value: 1 },
    link: { type: 'string', value: 'first' },
    mail: { type: 'string', value: 'first' },
    tel: { type: 'string', value: 'first' },
  });
const records = [
  row('a', 'Shot one', 'done', 'last part'),
  row('b', 'Shot two', 'draft', 'first part'),
  row('c', 'Shot three', 'draft', 'other'),
];

const show = async (searched = false) => {
  const mounted = await mountDatabase({
    fields,
    records,
    views: [testView(searched ? {} : { sorts: byState })],
    unread: true,
  });
  if (searched)
    fireEvent.change(await screen.findByLabelText('Search records by name'), {
      target: { value: 'shot' },
    });
  await screen.findByText('Shot one');
  return mounted;
};

const rowOf = (name: string) =>
  screen.getByText(name).closest<HTMLElement>('.database-table-row')!;
const boxOf = (name: string, column: string) =>
  rowOf(name).querySelector<HTMLInputElement | HTMLTextAreaElement>(
    `[data-column="${column}"] :is(input, textarea)`
  )!;
const pause = (ms: number) =>
  act(() => new Promise((resolve) => setTimeout(resolve, ms)));

/** One key at a time, each added to what the box shows by then. */
const type = async (
  box: HTMLInputElement | HTMLTextAreaElement,
  text: string,
  each?: (typed: number) => void
) => {
  box.focus();
  for (const [index, key] of [...text].entries()) {
    fireEvent.change(box, { target: { value: box.value + key } });
    await pause(20);
    each?.(index + 1);
  }
};
const noteOf = (node: unknown) =>
  (node as { fields: Record<string, FieldValue> }).fields.note?.value;

describe.each([
  ['sorted by options', false],
  ['searched by name', true],
])('typing in a table %s', (_, searched) => {
  it('keeps every key while typing, and saves the whole text', async () => {
    const { nodes, mutate, saved } = await show(searched);
    const box = boxOf('Shot two', 'note');
    await type(box, ' ABCDEFGH');
    expect(box.value).toBe('first part ABCDEFGH');

    await waitFor(() => expect(mutate).toHaveBeenCalled());
    // The rows are read again after the save.
    await pause(200);
    expect(box).toHaveValue('first part ABCDEFGH');
    expect(noteOf(nodes.get('b'))).toBe('first part ABCDEFGH');
    expect(noteOf(saved.get('b'))).toBe('first part ABCDEFGH');
    expect(noteOf(saved.get('a'))).toBe('last part');
    expect(noteOf(saved.get('c'))).toBe('other');
  });

  it('keeps every key of a text long enough to be saved midway', async () => {
    const { saved } = await show(searched);
    const box = boxOf('Shot one', 'note');
    await type(box, ' AB');
    await pause(700);
    await type(box, 'CD');
    await pause(700);
    await type(box, 'EF');
    expect(box.value).toBe('last part ABCDEF');
    await pause(700);
    expect(box.value).toBe('last part ABCDEF');
    expect(noteOf(saved.get('a'))).toBe('last part ABCDEF');
  });

  it.each(['link', 'mail', 'tel', 'count'])(
    'keeps every key in the column %s',
    async (column) => {
      const { saved } = await show(searched);
      const box = boxOf('Shot two', column);
      const before = box.value;
      await type(box, '2345');
      expect(box.value).toBe(before + '2345');
      act(() => box.blur());
      await pause(800);
      expect(box.value).toBe(before + '2345');
      expect(saved.get('b')).toMatchObject({
        fields: {
          [column]: {
            value: column === 'count' ? 12345 : before + '2345',
          },
        },
      });
    }
  );

  it('keeps the name that was typed', async () => {
    const { saved } = await show(searched);
    const line = rowOf('Shot two');
    fireEvent.click(screen.getByText('Shot two'));
    const box = line.querySelector<HTMLInputElement>('[data-column] input')!;
    await type(box, ' new');
    act(() => box.blur());
    // Not the old name until the rows are read again.
    expect(line).toHaveTextContent('Shot two new');
    await pause(300);
    expect(line).toHaveTextContent('Shot two new');
    expect(saved.get('b')).toMatchObject({ name: 'Shot two new' });
  });

  it('shows what someone else changes in another row while typing', async () => {
    const { arrive, saved } = await show(searched);
    const box = boxOf('Shot two', 'note');
    await type(box, ' ABCDEFGH', (typed) => {
      if (typed === 4)
        act(() =>
          arrive('c', {
            ...row('c', 'Shot three', 'draft', 'changed'),
          })
        );
    });
    expect(box.value).toBe('first part ABCDEFGH');
    expect(boxOf('Shot three', 'note').value).toBe('changed');
    await pause(800);
    expect(noteOf(saved.get('b'))).toBe('first part ABCDEFGH');
    expect(noteOf(saved.get('c'))).toBe('changed');
  });

  it('keeps what someone else changes in another column of the row', async () => {
    const { arrive, saved } = await show(searched);
    const box = boxOf('Shot two', 'note');
    await type(box, ' ABCD', (typed) => {
      if (typed === 3)
        act(() => {
          const now = row('b', 'Shot two', 'draft', 'first part');
          now.fields.tel = { type: 'string', value: 'theirs' };
          arrive('b', now);
        });
    });
    expect(box.value).toBe('first part ABCD');
    await pause(800);
    expect(noteOf(saved.get('b'))).toBe('first part ABCD');
    expect(saved.get('b')).toMatchObject({
      fields: { tel: { value: 'theirs' } },
    });
    expect(boxOf('Shot two', 'tel').value).toBe('theirs');
  });
});

const names = () =>
  [...document.querySelectorAll('.database-table-name-label')].map(
    (label) => label.textContent
  );

it('stays in the row that is typed in when the row moves', async () => {
  const { arrive, saved } = await show();
  expect(names()).toEqual(['Shot two', 'Shot three', 'Shot one']);
  const box = boxOf('Shot three', 'note');
  await type(box, ' AB');
  await pause(700);
  await type(box, 'CD', (typed) => {
    // Someone else puts the row above it at the end.
    if (typed === 1) act(() => arrive('b', row('b', 'Shot two', 'done', 'x')));
  });
  await pause(150);
  expect(names()).toEqual(['Shot three', 'Shot one', 'Shot two']);
  await type(box, 'EF');
  expect(box).toHaveFocus();
  expect(boxOf('Shot three', 'note')).toBe(box);
  await pause(700);
  expect(noteOf(saved.get('c'))).toBe('other ABCDEF');
  expect(noteOf(saved.get('b'))).toBe('x');
});

it.each(['board', 'list', 'gallery', 'calendar'] as DatabaseViewLayout[])(
  'shows a change in a %s before it is saved',
  async (layout) => {
    const { nodes } = await mountDatabase({
      fields: [
        ...fields,
        { id: 'day', type: 'date', name: 'Day', index: 'a6' },
      ],
      records: records.map((record) => ({
        ...record,
        fields: {
          ...record.fields,
          day: { type: 'string', value: new Date().toISOString() },
        } as Record<string, FieldValue>,
      })),
      views: [
        testView({
          layout,
          sorts: byState,
          groupBy: layout === 'calendar' ? 'day' : 'state',
        }),
      ],
      unread: true,
    });
    await screen.findAllByText('Shot two');
    act(() => {
      nodes.update('b', (draft) => {
        (draft as { name: string }).name = 'Renamed';
      });
    });
    expect(screen.queryByText('Shot two')).toBeNull();
    expect(screen.getAllByText('Renamed')).not.toHaveLength(0);
  }
);
