import { eq, useLiveQuery } from '@tanstack/react-db';
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { useState } from 'react';
import { DndProvider } from 'react-dnd';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LocalDatabaseViewNode, LocalNode } from '@colanode/client/types';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { ViewTabs } from '@colanode/ui/components/databases/view-tabs';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { DatabaseViewsContext } from '@colanode/ui/contexts/database-views';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { HTML5Backend } from '@colanode/ui/lib/dnd-backend';
import { sortViews } from '@colanode/ui/lib/view-order';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@colanode/ui/components/databases/view-icon', () => ({
  ViewIcon: () => null,
}));
vi.mock('@colanode/ui/components/databases/view-create-button', () => ({
  ViewCreateButton: () => null,
}));

type Outcome = 'accepted' | 'rejected' | 'rpc-failed';
type Input = {
  type: string;
  nodeId: string;
  attributes: Partial<LocalDatabaseViewNode>;
};

const makeView = (id: string, name: string, index: string) =>
  ({
    id,
    type: 'database_view',
    parentId: 'db',
    rootId: 'space',
    name,
    layout: 'table',
    index,
    createdAt: '2026-01-01T00:00:00.000Z',
    createdBy: 'user',
    updatedAt: null,
    updatedBy: null,
    localRevision: '1',
    serverRevision: '1',
  }) as LocalDatabaseViewNode;

const open: { cleanup: () => Promise<void> }[] = [];
afterEach(async () => {
  cleanup();
  for (const nodes of open.splice(0)) await nodes.cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// Everything between the menu and the worker is real. Only the answer of the
// worker is made up, and it is held back until the test gives it.
const mount = async () => {
  const saved = new Map<string, LocalNode>(
    [makeView('first', 'First', 'a0'), makeView('second', 'Second', 'a1')].map(
      (view) => [view.id, view]
    )
  );
  let publish!: (event: unknown) => void;
  const replies: Array<(outcome: Outcome) => void> = [];
  const mutate = vi.fn(async (input: Input) => {
    const outcome = await new Promise<Outcome>((resolve) =>
      replies.push(resolve)
    );
    if (outcome === 'rpc-failed')
      return { success: false, error: { message: 'Permission denied' } };
    if (outcome === 'rejected')
      return { success: true, output: { success: false } };
    const current = saved.get(input.nodeId);
    const node = {
      ...(current ?? makeView(input.nodeId, '', '')),
      ...input.attributes,
      localRevision: String(Number(current?.localRevision ?? 0) + 1),
    } as LocalNode;
    saved.set(node.id, node);
    publish({
      type: current ? 'node.updated' : 'node.created',
      workspace: { userId: 'user' },
      node,
    });
    return { success: true, output: { success: true } };
  });
  vi.stubGlobal('colanode', {
    executeQuery: async () => [...saved.values()],
    executeMutation: mutate,
  });
  vi.stubGlobal('eventBus', {
    subscribe: (listener: typeof publish) => {
      publish = listener;
      return 'subscription';
    },
    unsubscribe: vi.fn(),
  });
  const nodes = createNodesCollection('user');
  open.push(nodes);
  await nodes.preload();

  const select = vi.fn();
  const Tabs = () => {
    const [active, setActive] = useState('first');
    const { data } = useLiveQuery((q) =>
      q.from({ nodes }).where(({ nodes }) => eq(nodes.type, 'database_view'))
    );
    return (
      <DatabaseViewsContext.Provider
        value={{
          views: sortViews(data as LocalDatabaseViewNode[]),
          activeViewId: active,
          onActiveViewChange: (id) => {
            select(id);
            setActive(id);
          },
          inline: false,
          isLoading: false,
        }}
      >
        <ViewTabs />
      </DatabaseViewsContext.Provider>
    );
  };
  render(
    <WorkspaceContext.Provider
      value={{ userId: 'user', collections: { nodes } } as never}
    >
      <DatabaseContext.Provider
        value={
          { id: 'db', canEdit: true, isLocked: false, fields: [] } as never
        }
      >
        <DndProvider backend={HTML5Backend}>
          <Tabs />
        </DndProvider>
      </DatabaseContext.Provider>
    </WorkspaceContext.Provider>
  );
  const reply = async (outcome: Outcome) => {
    await waitFor(() => expect(replies).not.toHaveLength(0));
    await act(async () => replies.shift()!(outcome));
  };
  return { nodes, mutate, reply, saved, select };
};

const tabNames = () =>
  [...document.querySelectorAll('.database-view-tab')].map(
    (tab) => tab.textContent
  );
const currentTab = () =>
  document.querySelector('.database-view-tab-current')?.textContent;

const duplicate = async () => {
  fireEvent.contextMenu(await screen.findByText('First'));
  fireEvent.click(await screen.findByText('Duplicate view'));
};
const changeToList = async () => {
  fireEvent.contextMenu(await screen.findByText('First'));
  fireEvent.click(await screen.findByText('Change view type'));
  fireEvent.click(await screen.findByText('List'));
};

describe.each(['rpc-failed', 'rejected'] as const)(
  'when the worker answers %s',
  (outcome) => {
    it('says that the view was not duplicated and stays on it', async () => {
      const f = await mount();
      await duplicate();
      await f.reply(outcome);

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledExactlyOnceWith(
          'Could not duplicate the view.'
        )
      );
      expect(f.mutate.mock.calls[0]![0].type).toBe('node.create');
      expect(f.select).not.toHaveBeenCalled();
      expect(currentTab()).toBe('First');
      await waitFor(() => expect(tabNames()).toEqual(['First', 'Second']));
    });

    it('says that the type was not changed and keeps the old one', async () => {
      const f = await mount();
      await changeToList();
      expect(f.nodes.get('first')).toMatchObject({ layout: 'list' });
      await f.reply(outcome);

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledExactlyOnceWith(
          'Could not change the view type.'
        )
      );
      expect(f.mutate.mock.calls[0]![0].type).toBe('node.update');
      expect(f.nodes.get('first')).toMatchObject({ layout: 'table' });
      expect(currentTab()).toBe('First');
    });
  }
);

it('shows the copy only once it is saved', async () => {
  const f = await mount();
  await duplicate();
  await waitFor(() => expect(f.mutate).toHaveBeenCalledOnce());
  expect(f.select).not.toHaveBeenCalled();
  await f.reply('accepted');

  const id = f.mutate.mock.calls[0]![0].nodeId;
  await waitFor(() => expect(f.select).toHaveBeenCalledExactlyOnceWith(id));
  expect(currentTab()).toBe('First (copy)');
  expect(tabNames()).toEqual(['First', 'First (copy)', 'Second']);
  expect(toast.error).not.toHaveBeenCalled();
});

it('keeps a changed type without a word', async () => {
  const f = await mount();
  await changeToList();
  await f.reply('accepted');
  await waitFor(() =>
    expect(f.saved.get('first')).toMatchObject({ layout: 'list' })
  );
  expect(f.nodes.get('first')).toMatchObject({ layout: 'list' });
  expect(toast.error).not.toHaveBeenCalled();
});

it('lets a copy be dragged to another place', async () => {
  const f = await mount();
  await duplicate();
  await f.reply('accepted');
  await waitFor(() => expect(currentTab()).toBe('First (copy)'));

  const draggable = (name: string) => {
    const tab = screen.getByText(name).closest<HTMLElement>('[draggable]')!;
    tab.getBoundingClientRect = () => new DOMRect(100, 0, 80, 30);
    return tab;
  };
  const source = draggable('First (copy)');
  const target = draggable('First');
  const dataTransfer = {
    types: [],
    setData: vi.fn(),
    setDragImage: vi.fn(),
    effectAllowed: 'all',
    dropEffect: 'none',
  };
  const over = (type: 'dragEnter' | 'dragOver' | 'drop') => {
    const event = createEvent[type](target, { dataTransfer });
    Object.defineProperties(event, {
      clientX: { value: 105 },
      clientY: { value: 10 },
    });
    fireEvent(target, event);
  };
  fireEvent.dragStart(source, { dataTransfer });
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  over('dragEnter');
  over('dragOver');
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  over('drop');
  fireEvent.dragEnd(source, { dataTransfer });
  await f.reply('accepted');

  await waitFor(() =>
    expect(tabNames()).toEqual(['First (copy)', 'First', 'Second'])
  );
  expect(currentTab()).toBe('First (copy)');
});
