import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ContextType } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { DatabaseViews } from '@colanode/ui/components/databases/database-views';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { useDatabaseViews } from '@colanode/ui/contexts/database-views';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

// A database can hold hundreds of views. The one on show is read by ID and
// drawn first; which one that is must come out the same as when the whole
// list was read before anything was drawn.
type BackendFilter = { field: string[]; operator: string; value: unknown };
type BackendQuery = { type: string; filters: BackendFilter[] };

const state = vi.hoisted(() => ({
  activeViewId: undefined as string | undefined,
  mounts: 0,
}));

vi.mock('@colanode/ui/lib/nodes', () => ({ applyNodeTransaction: vi.fn() }));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [state.activeViewId, vi.fn()],
}));
vi.mock('@colanode/ui/components/databases/view', async () => {
  const { useState } = await import('react');
  return {
    View: ({ view }: { view: { id: string } }) => {
      // Stands for the rows, which the real view asks for as it is drawn.
      useState(() => {
        state.mounts += 1;
        void window.colanode.executeQuery({ type: 'rows' } as never);
      });
      const { views, isLoading } = useDatabaseViews();
      return (
        <div>
          <p>{view.id} is shown</p>
          <p data-testid="tabs">{views.map((item) => item.id).join(' ')}</p>
          {isLoading && <p>more tabs coming</p>}
        </div>
      );
    },
  };
});

const view = (id: string, index: string, inline?: boolean) =>
  ({
    id,
    type: 'database_view',
    parentId: 'database-1',
    rootId: 'space-1',
    name: id,
    layout: 'table',
    index,
    inline,
    localRevision: '1',
    serverRevision: '1',
  }) as unknown as LocalNode;

const views = [
  view('first', 'a0'),
  view('second', 'a1'),
  view('embed-a', 'a2', true),
  view('embed-b', 'a3', true),
];

const isNamed = (query: BackendQuery) =>
  query.filters?.some((filter) => filter.field[0] === 'id');
const isList = (query: BackendQuery) =>
  query.filters?.some((filter) => filter.field[0] === 'parentId') &&
  !isNamed(query);

let asked: string[];
let answerNamed: () => void;
let answerList: () => void;

const open = (initialViewId?: string, inline = true) => {
  const named = new Promise<void>((resolve) => (answerNamed = resolve));
  const list = new Promise<void>((resolve) => (answerList = resolve));
  asked = [];
  Object.assign(window, {
    colanode: {
      executeQuery: vi.fn(async (query: BackendQuery) => {
        if (query.type === 'rows') {
          asked.push('rows');
          return [];
        }
        if (isNamed(query)) {
          asked.push('named');
          await named;
          return views.filter((item) =>
            query.filters.every(
              ({ field, operator, value }) =>
                field[0] !== 'id' ||
                (operator === 'in'
                  ? (value as string[]).includes(item.id)
                  : value === item.id)
            )
          );
        }
        if (isList(query)) {
          asked.push('list');
          await list;
          return views;
        }
        return [];
      }),
    },
    eventBus: { subscribe: () => 'test', unsubscribe: vi.fn() },
  });
  const nodes = createNodesCollection('member');
  const tree = () => (
    <WorkspaceContext.Provider
      value={
        { userId: 'member', collections: { nodes } } as unknown as ContextType<
          typeof WorkspaceContext
        >
      }
    >
      <DatabaseContext.Provider
        value={{ id: 'database-1', name: 'Tasks', fields: [] } as never}
      >
        <DatabaseViews inline={inline} initialViewId={initialViewId} />
      </DatabaseContext.Provider>
    </WorkspaceContext.Provider>
  );
  const mounted = render(tree());
  return (id: string) => {
    state.activeViewId = id;
    mounted.rerender(tree());
  };
};

const settle = () => act(() => new Promise((done) => setTimeout(done, 20)));

beforeEach(() => {
  state.activeViewId = undefined;
  state.mounts = 0;
});
afterEach(cleanup);

it('shows the named view, and asks for its rows, before the other tabs are read', async () => {
  open('embed-a');
  expect(screen.getByRole('status')).toHaveTextContent('Loading Tasks…');

  answerNamed();
  expect(await screen.findByText('embed-a is shown')).toBeInTheDocument();
  expect(screen.getByTestId('tabs')).toHaveTextContent(/^embed-a$/);
  expect(screen.getByText('more tabs coming')).toBeInTheDocument();
  await waitFor(() => expect(asked).toEqual(['named', 'rows', 'list']));

  answerList();
  await waitFor(() =>
    expect(screen.getByTestId('tabs')).toHaveTextContent(
      /^first second embed-a$/
    )
  );
  expect(screen.queryByText('more tabs coming')).toBeNull();
  // The view on show is the same one, not a second copy that reads again.
  expect(state.mounts).toBe(1);
});

it('prefers the tab this device remembers over the one the embed names', async () => {
  state.activeViewId = 'second';
  open('embed-a');
  answerNamed();
  expect(await screen.findByText('second is shown')).toBeInTheDocument();
  answerList();
  await settle();
  expect(screen.getByText('second is shown')).toBeInTheDocument();
  expect(state.mounts).toBe(1);
});

it.each(['deleted', 'embed-b'])(
  'returns to the view the embed names when the remembered tab is %s',
  async (remembered) => {
    state.activeViewId = remembered;
    open('embed-a');
    answerNamed();
    expect(await screen.findByText('embed-a is shown')).toBeInTheDocument();
    expect(state.mounts).toBe(1);
  }
);

it('waits for the list when nothing names a view that still exists', async () => {
  state.activeViewId = 'embed-b';
  open('deleted');
  answerNamed();
  await settle();
  expect(screen.queryByText(/is shown/)).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('Loading Tasks…');

  answerList();
  expect(await screen.findByText('first is shown')).toBeInTheDocument();
  expect(screen.getByTestId('tabs')).toHaveTextContent(/^first second$/);
});

it('reads the list straight away when no view is named', async () => {
  open(undefined, false);
  expect(asked).toEqual(['list']);
  expect(screen.queryByRole('status')).toBeNull();
  answerList();
  expect(await screen.findByText('first is shown')).toBeInTheDocument();
});

it('keeps the loaded tab list mounted when a newly selected ID is still loading', async () => {
  const select = open();
  answerList();
  await screen.findByText('first is shown');
  select('second');
  await settle();
  expect(screen.getByTestId('tabs')).toHaveTextContent(/^first second$/);
  expect(screen.getByText('second is shown')).toBeInTheDocument();
  answerNamed();
  await settle();
  expect(asked.filter((x) => x === 'list')).toHaveLength(1);
  expect(state.mounts).toBe(2);
});
