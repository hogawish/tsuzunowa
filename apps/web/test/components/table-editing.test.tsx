import {
  createEvent,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DatabaseViewLayout, FieldAttributes } from '@colanode/core';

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
  cell(row, column).querySelector<HTMLInputElement | HTMLTextAreaElement>(
    'input, textarea'
  );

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

  it('keeps the lines of a text, and starts a new one with Shift', async () => {
    const lines = 'First line\nSecond line';
    const { nodes, mutate } = await mountDatabase({
      fields: [note, count],
      records: [
        testRecord('a', 'Shot 1', { note: { type: 'text', value: lines } }),
        testRecord('b', 'Shot 2'),
      ],
    });
    await screen.findByText('Shot 2');
    const input = box(0, 'note')!;
    expect(input.value).toBe(lines);

    // Opened and left again.
    input.focus();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(box(1, 'note')).toHaveFocus();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(mutate).not.toHaveBeenCalled();

    input.focus();
    const newLine = createEvent.keyDown(input, {
      key: 'Enter',
      shiftKey: true,
    });
    fireEvent(input, newLine);
    expect(newLine.defaultPrevented).toBe(false);
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: input.value + '\nThird' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(box(1, 'note')).toHaveFocus();
    expect(nodes.get('a')).toMatchObject({
      fields: { note: { value: lines + '\nThird' } },
    });
    await waitFor(() => expect(mutate).toHaveBeenCalledOnce());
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

describe('a row added to a table', () => {
  const leftOut = /new and (is|are) kept here/;
  const show = async (view = testView(), rows = 2) => {
    const mounted = await mountDatabase({
      fields: [note, count],
      views: [view],
      records: Array.from({ length: rows }, (_, index) =>
        // The ids sort before the one of a new row.
        testRecord(`00r${String(index).padStart(2, '0')}`, `Shot ${index}`, {
          count: { type: 'number', value: index },
        })
      ),
    });
    await screen.findByText('Shot 1');
    return mounted;
  };
  const rowCount = () =>
    document.querySelectorAll('.database-table-row').length;
  const add = async () => {
    const before = rowCount();
    fireEvent.click(screen.getByRole('button', { name: 'Add record' }));
    await waitFor(() => expect(rowCount()).toBe(before + 1));
    return before;
  };

  it('is named in place, without opening it', async () => {
    const { nodes, mutate, path } = await show();
    const row = await add();
    expect(box(row, 'name')).toHaveFocus();
    expect(screen.queryByText(leftOut)).toBeNull();
    fireEvent.change(box(row, 'name')!, { target: { value: 'Shot 3' } });
    fireEvent.keyDown(box(row, 'name')!, { key: 'Enter' });
    expect(await screen.findByText('Shot 3')).toBeVisible();
    expect(
      [...nodes.values()].map((node) => 'name' in node && node.name)
    ).toContain('Shot 3');
    expect(path()).toBe('/workspace/user/db');
    await waitFor(() => expect(mutate).toHaveBeenCalledTimes(2));
  });

  it('can be opened while its name is typed, and keeps the name', async () => {
    const { nodes, path } = await show();
    const row = await add();
    const input = box(row, 'name')!;
    fireEvent.change(input, { target: { value: 'Shot 3' } });
    const open = within(cell(row, 'name')).getByRole('link', { name: 'Open' });
    // Pressing the button alone does not end typing.
    expect(fireEvent.mouseDown(open)).toBe(false);
    fireEvent.click(open);
    const added = [...nodes.values()].find(
      (node) => 'name' in node && node.name === 'Shot 3'
    )!;
    await waitFor(() =>
      expect(path()).toBe('/workspace/user/db/modal/' + added.id)
    );
  });

  it('is opened by the button above the table', async () => {
    const { nodes, path } = await show();
    const before = new Set(nodes.keys());
    fireEvent.click(screen.getByRole('button', { name: 'New' }));
    const id = [...nodes.keys()].find((key) => !before.has(key as string));
    expect(id).toBeDefined();
    await waitFor(() => expect(path()).toBe('/workspace/user/db/modal/' + id));
    expect(rowCount()).toBe(3);
    expect(box(2, 'name')).toBeNull();
  });

  it.each(['list', 'board', 'calendar', 'gallery', 'timeline', 'canvas'])(
    'is opened by the same button above a %s',
    async (layout) => {
      const { path } = await mountDatabase({
        fields: [note],
        views: [testView({ layout: layout as DatabaseViewLayout })],
      });
      fireEvent.click(await screen.findByRole('button', { name: 'New' }));
      await waitFor(() => expect(path()).toContain('/db/modal/'));
    }
  );

  it('is not offered to someone who cannot add one', async () => {
    await mountDatabase({
      fields: [note],
      records: [testRecord('a', 'Shot 1')],
      role: 'viewer',
    });
    await screen.findByText('Shot 1');
    expect(screen.queryByRole('button', { name: 'New' })).toBeNull();
    expect(screen.queryByText('Add record')).toBeNull();
  });

  it.each([
    [
      'a filter',
      testView({
        filters: {
          name: {
            id: 'name',
            type: 'field',
            fieldId: 'name',
            operator: 'contains',
            value: 'Shot',
          },
        },
      }),
      3,
    ],
    ['the number of rows read', testView({ rowsPerPage: 10 }), 12],
  ])(
    'stays in sight with a reason when %s leaves it out',
    async (_, view, rows) => {
      const { path } = await show(view, rows);
      const row = await add();
      expect(await screen.findByText(leftOut)).toBeVisible();
      fireEvent.change(box(row, 'name')!, { target: { value: 'Added' } });
      fireEvent.blur(box(row, 'name')!);
      expect(await screen.findByText('Added')).toBeVisible();

      await add();
      expect(screen.getByText(/The last 2 rows are new/)).toBeVisible();
      expect(screen.getByText('Added')).toBeVisible();
      expect(path()).toBe('/workspace/user/db');
    }
  );

  it('is named in place in a view of chosen rows', async () => {
    const { nodes } = await show(testView({ recordIds: ['00r00', '00r01'] }));
    const row = await add();
    await waitFor(() => expect(box(row, 'name')).toHaveFocus());
    expect(
      (nodes.get('view') as unknown as { recordIds: string[] }).recordIds
    ).toHaveLength(3);
    expect(screen.queryByText(leftOut)).toBeNull();
  });

  it('is not opened when it is a copy', async () => {
    const { path } = await show(testView({ rowsPerPage: 10 }), 12);
    fireEvent.contextMenu(screen.getByText('Shot 1'));
    fireEvent.click(await screen.findByText('Duplicate this row'));
    expect(await screen.findByText(leftOut)).toBeVisible();
    expect(screen.getAllByText('Shot 1')).toHaveLength(2);
    expect(path()).toBe('/workspace/user/db');
  });
});
