import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { DndProvider } from 'react-dnd';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { DatabaseViews } from '@colanode/ui/components/databases/database-views';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { HTML5Backend } from '@colanode/ui/lib/dnd-backend';

// Views imported from a Notion page embed are marked inline. They belong to
// the block on the page, not to the database, so a reader who opens the
// database must not find them in the tab row — while the page's own embed
// must keep showing exactly the view it was pointed at.
const state = vi.hoisted(() => ({
  views: [] as {
    id: string;
    name: string;
    layout: string;
    inline?: boolean;
  }[],
  activeViewId: undefined as string | undefined,
}));

vi.mock('@tanstack/react-db', () => ({
  eq: vi.fn(),
  useLiveQuery: () => ({ data: state.views, isLoading: false }),
}));
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ state: { matches: [] }, navigate: vi.fn() }),
}));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [state.activeViewId, vi.fn()],
}));
vi.mock('@colanode/ui/components/databases/view-icon', () => ({
  ViewIcon: () => null,
}));
vi.mock('@colanode/ui/components/databases/view-create-button', () => ({
  ViewCreateButton: () => null,
}));
vi.mock('@colanode/ui/components/databases/view', async () => {
  const { ViewTabs } =
    await import('@colanode/ui/components/databases/view-tabs');
  return {
    View: ({ view }: { view: (typeof state.views)[number] }) => (
      <div>
        <p>{view.name} is active</p>
        <ViewTabs />
      </div>
    ),
  };
});

let queryClient: QueryClient;

beforeEach(() => {
  queryClient = new QueryClient();
  state.activeViewId = undefined;
  state.views = [
    { id: 'table-1', name: 'Imported table', layout: 'table' },
    { id: 'inline-1', name: 'Imported view 1', layout: 'table', inline: true },
    { id: 'inline-2', name: 'Imported view 2', layout: 'table', inline: true },
  ];
});

afterEach(cleanup);

const content = (initialViewId?: string) => (
  <WorkspaceContext.Provider
    value={{ userId: 'member', collections: { nodes: {} } } as never}
  >
    <DatabaseContext.Provider
      value={
        {
          id: 'database-1',
          fields: [],
          canEdit: true,
          isLocked: false,
        } as never
      }
    >
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <DatabaseViews initialViewId={initialViewId} />
        </DndProvider>
      </QueryClientProvider>
    </DatabaseContext.Provider>
  </WorkspaceContext.Provider>
);

const tabs = () =>
  screen
    .getAllByRole('presentation')
    .map((tab) => tab.textContent)
    .filter((name): name is string => !!name);

it('opens the database on its own view and leaves embedded views out of the tabs', () => {
  render(content());

  expect(screen.getByText('Imported table is active')).toBeInTheDocument();
  expect(tabs()).toEqual(['Imported table']);
});

it('still shows the embedded view the page points at, with its own tab', () => {
  render(content('inline-2'));

  expect(screen.getByText('Imported view 2 is active')).toBeInTheDocument();
  expect(tabs()).toEqual(['Imported table', 'Imported view 2']);
});

it('ignores a stored active view that belongs to another page embed', () => {
  state.activeViewId = 'inline-1';
  render(content());

  expect(screen.getByText('Imported table is active')).toBeInTheDocument();
  expect(tabs()).toEqual(['Imported table']);
});

it('keeps the embed tab available when the reader selects another view', () => {
  const { rerender } = render(content('inline-2'));
  state.activeViewId = 'table-1';
  rerender(content('inline-2'));
  expect(screen.getByText('Imported table is active')).toBeInTheDocument();
  expect(tabs()).toEqual(['Imported table', 'Imported view 2']);
  state.activeViewId = 'inline-2';
  rerender(content('inline-2'));
  expect(screen.getByText('Imported view 2 is active')).toBeInTheDocument();
});

it('does not select a page embed when the database has no view of its own', () => {
  state.views = state.views.filter((view) => view.inline);
  render(content());
  expect(screen.queryByText(/is active/)).toBeNull();
  expect(screen.queryAllByRole('presentation')).toHaveLength(0);
});
