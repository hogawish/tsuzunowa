import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { DndProvider } from 'react-dnd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LocalDatabaseViewNode } from '@colanode/client/types';
import { ViewTabs } from '@colanode/ui/components/databases/view-tabs';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { DatabaseViewsContext } from '@colanode/ui/contexts/database-views';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { databaseRecordDragMime } from '@colanode/ui/lib/database-drag';
import { HTML5Backend } from '@colanode/ui/lib/dnd-backend';
import { moveView, sortViews } from '@colanode/ui/lib/view-order';

vi.mock('@colanode/ui/components/databases/view-icon', () => ({
  ViewIcon: () => null,
}));
vi.mock('@colanode/ui/components/databases/view-create-button', () => ({
  ViewCreateButton: () => null,
}));

const views = (...indexes: string[]) =>
  indexes.map((index, position) => ({ id: 'abcdef'[position]!, index }));
const orderAfter = (
  before: ReturnType<typeof views>,
  ...move: [string, string, 'before' | 'after']
) => {
  const changes = moveView(before, ...move);
  const after = before.map(
    (view) => changes.find((change) => change.id === view.id) ?? view
  );
  return {
    changed: changes.map((change) => change.id),
    order: sortViews(after)
      .map((view) => view.id)
      .join(''),
  };
};

describe('the place of a moved view', () => {
  it.each([
    ['c', 'a', 'before', 'cabd'],
    ['a', 'd', 'after', 'bcda'],
    ['a', 'c', 'before', 'bacd'],
    ['d', 'a', 'after', 'adbc'],
  ] as const)('puts %s %s %s, giving %s', (id, anchor, side, order) => {
    expect(orderAfter(views('a0', 'a1', 'a2', 'a3'), id, anchor, side)).toEqual(
      { changed: [id], order }
    );
  });

  it('stores nothing when the view is already there', () => {
    const before = views('a0', 'a1', 'a2');
    expect(moveView(before, 'b', 'a', 'after')).toEqual([]);
    expect(moveView(before, 'b', 'c', 'before')).toEqual([]);
    expect(moveView(before, 'b', 'b', 'after')).toEqual([]);
    expect(moveView(before, 'b', 'gone', 'after')).toEqual([]);
  });

  it('can be the first one time after time', () => {
    let current = views('a0', 'a1', 'a2');
    for (let turn = 0; turn < 80; turn += 1) {
      const last = current.at(-1)!;
      const [change] = moveView(current, last.id, current[0]!.id, 'before');
      current = sortViews(
        current.map((view) => (view.id === last.id ? change! : view))
      );
      expect(current[0]!.id).toBe(last.id);
    }
  });

  it('makes room between views that share one position', () => {
    expect(
      orderAfter(views('a0', 'a1', 'a1', 'a1', 'a2'), 'e', 'b', 'after')
    ).toEqual({ changed: ['e', 'c', 'd'], order: 'abecd' });
    expect(orderAfter(views('a1', 'a1', 'a1'), 'a', 'b', 'after')).toEqual({
      changed: ['a', 'c'],
      order: 'bac',
    });
  });
});

const update = vi.fn();
const stored = [
  { id: 'first', name: 'First', index: 'a0' },
  { id: 'second', name: 'Second', index: 'a1' },
  { id: 'third', name: 'Third', index: 'a2' },
].map((view) => ({ ...view, type: 'database_view', layout: 'table' }));

const row = (databaseId: string, access: object, prefix = '') => (
  <DatabaseContext.Provider
    value={
      { id: databaseId, canEdit: true, isLocked: false, ...access } as never
    }
  >
    <DatabaseViewsContext.Provider
      value={{
        views: stored.map((view) => ({
          ...view,
          id: prefix + view.id,
          name: prefix + view.name,
        })) as unknown as LocalDatabaseViewNode[],
        activeViewId: 'first',
        onActiveViewChange: vi.fn(),
        inline: false,
        isLoading: 'isLoading' in access,
      }}
    >
      <ViewTabs />
    </DatabaseViewsContext.Provider>
  </DatabaseContext.Provider>
);
const show = (access = {}) =>
  render(
    <WorkspaceContext.Provider
      value={{ userId: 'member', collections: { nodes: { update } } } as never}
    >
      <DndProvider backend={HTML5Backend}>
        {row('database', access)}
        {row('other-database', {}, 'Other ')}
      </DndProvider>
    </WorkspaceContext.Provider>
  );
const tab = (name: string) => {
  const node = screen.getByText(name).closest<HTMLElement>('[draggable]')!;
  node.getBoundingClientRect = () => new DOMRect(100, 0, 80, 30);
  return node;
};

const drag = async (from: string, to: string, x: number) => {
  const types: string[] = [];
  const dataTransfer = {
    types,
    setData: (type: string) => types.push(type),
    setDragImage: vi.fn(),
    effectAllowed: 'all',
    dropEffect: 'none',
  };
  const at = (event: Event) => {
    Object.defineProperties(event, {
      clientX: { value: x },
      clientY: { value: 10 },
    });
    return event;
  };
  const source = tab(from);
  const target = tab(to);
  fireEvent.dragStart(source, { dataTransfer });
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  fireEvent(target, at(createEvent.dragEnter(target, { dataTransfer })));
  fireEvent(target, at(createEvent.dragOver(target, { dataTransfer })));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  const line = document
    .querySelector('[data-drop-side]')
    ?.getAttribute('data-drop-side');
  fireEvent(target, at(createEvent.drop(target, { dataTransfer })));
  fireEvent.dragEnd(source, { dataTransfer });
  return { line, types };
};

beforeEach(() => update.mockReset());
afterEach(cleanup);

it('moves a tab to the side of the tab it is dropped on', async () => {
  show();
  const { line, types } = await drag('Third', 'First', 105);

  expect(line).toBe('before');
  // An embedded database sits in an editor that would take the drop itself.
  expect(types).toContain(databaseRecordDragMime);
  expect(update).toHaveBeenCalledOnce();
  const [id, change] = update.mock.calls[0]!;
  const draft = { ...stored[2]! };
  change(draft);
  expect(id).toBe('third');
  expect(draft.index < 'a0').toBe(true);

  expect((await drag('First', 'Second', 175)).line).toBe('after');
  expect(update.mock.calls[1]![0]).toBe('first');
});

it('scrolls the row while a tab is held near its edge', async () => {
  show();
  const row = tab('First').parentElement!;
  row.getBoundingClientRect = () => new DOMRect(0, 0, 200, 30);
  await drag('First', 'Second', 100);
  expect(row.scrollLeft).toBe(0);
  await drag('First', 'Second', 175);
  const scrolled = row.scrollLeft;
  expect(scrolled).toBeGreaterThan(0);
  await drag('First', 'Second', 5);
  expect(row.scrollLeft).toBeLessThan(scrolled);
});

it('does not take a tab of another database', async () => {
  show();
  expect((await drag('Other Third', 'First', 105)).line).toBeUndefined();
  expect(update).not.toHaveBeenCalled();
});

it.each([
  ['a reader who cannot edit', { canEdit: false }],
  ['a locked database', { isLocked: true }],
  ['tabs that are still being read', { isLoading: true }],
])('keeps the tabs in place for %s', (_, access) => {
  show(access);
  expect(screen.getByText('First').closest('[draggable]')).toBeNull();
});
