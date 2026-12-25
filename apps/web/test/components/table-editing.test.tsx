import {
  createEvent,
  fireEvent,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FieldAttributes } from '@colanode/core';

import {
  mountDatabase,
  testRecord,
  unmountDatabase,
} from '../helpers/database';

vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));

afterEach(unmountDatabase);

const note: FieldAttributes = {
  id: 'note',
  type: 'text',
  name: 'Note',
  index: 'a0',
};
const count: FieldAttributes = {
  id: 'count',
  type: 'number',
  name: 'Count',
  index: 'a1',
};
const cell = (row: number, column: string) =>
  document
    .querySelectorAll<HTMLElement>('.database-table-row')
    [row]!.querySelector<HTMLElement>(`[data-column="${column}"]`)!;
const box = (row: number, column: string) =>
  cell(row, column).querySelector('input');

describe('Enter in a table cell', () => {
  const show = async () => {
    const mounted = await mountDatabase({
      fields: [note, count],
      records: [testRecord('a', 'Shot 1'), testRecord('b', 'Shot 2')],
    });
    await screen.findByText('Shot 2');
    return mounted;
  };

  it('goes on in the same column of the next row, and stops at the last', async () => {
    const { nodes, mutate } = await show();
    box(0, 'count')!.focus();
    fireEvent.change(box(0, 'count')!, { target: { value: '12' } });
    fireEvent.keyDown(box(0, 'count')!, { key: 'Enter' });
    expect(nodes.get('a')).toMatchObject({ fields: { count: { value: 12 } } });
    expect(box(1, 'count')).toHaveFocus();

    fireEvent.keyDown(box(1, 'count')!, { key: 'Enter' });
    expect(document.body).toHaveFocus();
    await waitFor(() => expect(mutate).toHaveBeenCalled());
  });

  it('saves a name and edits the next one', async () => {
    const { nodes } = await show();
    fireEvent.click(screen.getByText('Shot 1'));
    fireEvent.change(box(0, 'name')!, { target: { value: 'Opening' } });
    fireEvent.keyDown(box(0, 'name')!, { key: 'Enter' });
    expect(nodes.get('a')).toMatchObject({ name: 'Opening' });
    expect(box(0, 'name')).toBeNull();
    expect(box(1, 'name')).toHaveFocus();

    // Nothing was typed in this one.
    fireEvent.keyDown(box(1, 'name')!, { key: 'Enter' });
    expect(box(1, 'name')).toBeNull();
    expect(nodes.get('b')).toMatchObject({ name: 'Shot 2' });
  });

  it.each([
    ['while text is being converted', { isComposing: true }],
    ['sent by Safari after the conversion', { keyCode: 229 }],
  ])('stays in the cell for an Enter %s', async (_, init) => {
    await show();
    fireEvent.click(screen.getByText('Shot 1'));
    for (const column of ['name', 'note']) {
      const input = box(0, column)!;
      input.focus();
      const event = createEvent.keyDown(input, { key: 'Enter', ...init });
      fireEvent(input, event);
      expect(event.defaultPrevented).toBe(false);
      expect(input).toHaveFocus();
    }
  });
});
