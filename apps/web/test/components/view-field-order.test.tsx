import {
  act,
  createEvent,
  fireEvent,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { FieldAttributes } from '@colanode/core';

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

const fields = ['Cut', 'Frames', 'Memo', 'Staff'].map(
  (name, index): FieldAttributes => ({
    id: name.toLowerCase(),
    type: 'text',
    name,
    index: `a${index}`,
  })
);
// Shown in the order Staff, Cut, Frames (hidden), Memo.
const view = testView({
  fields: {
    staff: { id: 'staff', index: 'Zz' },
    frames: { id: 'frames', display: false },
  },
});

const show = async (
  options: Partial<Parameters<typeof mountDatabase>[0]> = {}
) => {
  const mounted = await mountDatabase({
    fields,
    views: [view],
    records: [testRecord('a', 'Shot 1')],
    ...options,
  });
  fireEvent.click(await screen.findByLabelText('View settings'));
  await screen.findByText('Fields');
  return mounted;
};
const rows = () => [
  ...document.querySelectorAll<HTMLElement>('[data-view-field]'),
];
const listed = () => rows().map((row) => row.dataset.viewField);
const columns = () =>
  [
    ...document
      .querySelector('.database-table-row')!
      .querySelectorAll<HTMLElement>('[data-column]'),
  ].map((cell) => cell.dataset.column);

/** Drags a field as a browser does, and tells whether it could be picked up. */
const drag = async (from: string, to: string, y: number) => {
  const row = (id: string) => rows().find((r) => r.dataset.viewField === id)!;
  const [source, target] = [row(from), row(to)];
  target.getBoundingClientRect = () => new DOMRect(0, 100, 200, 30);
  const dataTransfer = {
    types: [],
    setData: vi.fn(),
    setDragImage: vi.fn(),
    effectAllowed: 'all',
    dropEffect: 'none',
  };
  const at = (event: Event) => {
    Object.defineProperties(event, {
      clientX: { value: 10 },
      clientY: { value: y },
    });
    return event;
  };
  // A browser sends nothing more, no drop either, once the start is refused.
  if (!fireEvent.dragStart(source, { dataTransfer })) return false;
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  fireEvent(target, at(createEvent.dragEnter(target, { dataTransfer })));
  fireEvent(target, at(createEvent.dragOver(target, { dataTransfer })));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  fireEvent(target, at(createEvent.drop(target, { dataTransfer })));
  fireEvent.dragEnd(source, { dataTransfer });
  return true;
};

it('lists the fields in the order of the view, hidden ones too', async () => {
  await show();
  expect(listed()).toEqual(['staff', 'cut', 'frames', 'memo']);
});

it.each([
  ['to the front', 'memo', 'staff', 101, ['memo', 'staff', 'cut', 'frames']],
  ['to the end', 'staff', 'memo', 129, ['cut', 'frames', 'memo', 'staff']],
  ['up', 'memo', 'cut', 129, ['staff', 'cut', 'memo', 'frames']],
  ['down', 'staff', 'frames', 101, ['cut', 'staff', 'frames', 'memo']],
])('moves a field %s, in the table as well', async (_, from, to, y, order) => {
  await show();
  expect(await drag(from, to, y)).toBe(true);
  await waitFor(() => expect(listed()).toEqual(order));
  expect(columns()).toEqual([
    'name',
    ...order.filter((field) => field !== 'frames'),
  ]);
});

it.each([{ locked: true }, { role: 'viewer' as const }])(
  'does not move a field for %o',
  async (options) => {
    const { mutate } = await show(options);
    expect(await drag('memo', 'staff', 101)).toBe(false);
    expect(listed()).toEqual(['staff', 'cut', 'frames', 'memo']);
    expect(mutate).not.toHaveBeenCalled();
  }
);
