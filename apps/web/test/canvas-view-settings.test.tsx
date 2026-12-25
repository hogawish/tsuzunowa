import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { DndProvider } from 'react-dnd';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { DatabaseViews } from '@colanode/ui/components/databases/database-views';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { HTML5Backend } from '@colanode/ui/lib/dnd-backend';

const state = vi.hoisted(() => ({
  views: [] as { id: string; name: string; layout: string }[],
  activeViewId: 'canvas-1',
  deleteNode: vi.fn(),
  insertNode: vi.fn(),
  toggleLock: vi.fn(),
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
vi.mock('@colanode/ui/hooks/use-records-query', () => ({
  useRecordsQuery: () => ({ data: [], isReady: true }),
}));
vi.mock('@colanode/ui/components/databases/view', async () => {
  const { CanvasView } =
    await import('@colanode/ui/components/databases/canvas/canvas-view');
  const { DatabaseViewContext } =
    await import('@colanode/ui/contexts/database-view');
  return {
    View: ({ view }: { view: (typeof state.views)[number] }) =>
      view.layout === 'canvas' ? (
        <DatabaseViewContext.Provider
          value={{ ...view, filters: [], sorts: [] } as never}
        >
          <CanvasView viewNode={view as never} />
        </DatabaseViewContext.Provider>
      ) : (
        <p>{view.name} is active</p>
      ),
  };
});
vi.mock('@colanode/ui/components/databases/canvas/canvas-surface', () => ({
  CanvasSurface: () => <div>Canvas</div>,
}));
vi.mock('@colanode/ui/components/databases/database-record-link', () => ({
  DatabaseRecordLink: () => null,
}));
vi.mock('@colanode/ui/components/databases/search/view-filter-button', () => ({
  ViewFilterButton: () => null,
}));
vi.mock('@colanode/ui/components/databases/search/view-search-bar', () => ({
  ViewSearchBar: () => null,
}));
vi.mock('@colanode/ui/components/databases/view-icon', () => ({
  ViewIcon: () => null,
}));
vi.mock('@colanode/ui/components/databases/view-avatar-input', () => ({
  ViewAvatarInput: () => null,
}));
vi.mock('@colanode/ui/components/databases/view-rename-input', () => ({
  ViewRenameInput: ({
    name,
    readOnly,
  }: {
    name: string;
    readOnly: boolean;
  }) => (
    <input
      aria-label="View name"
      value={name}
      readOnly={readOnly}
      onChange={() => {}}
    />
  ),
}));
let queryClient: QueryClient;

beforeEach(() => {
  queryClient = new QueryClient();
  state.insertNode.mockReset().mockImplementation((view) => {
    state.views.push(view);
    return { isPersisted: { promise: Promise.resolve() } };
  });
  state.views = [
    { id: 'canvas-1', name: 'Canvas view', layout: 'canvas' },
    { id: 'table-1', name: 'Table view', layout: 'table' },
  ];
  state.deleteNode.mockReset().mockImplementation((id: string) => {
    state.views = state.views.filter((view) => view.id !== id);
  });
  state.toggleLock.mockReset();
});

afterEach(cleanup);

const content = (canEdit = true, isLocked = false) => (
  <WorkspaceContext.Provider
    value={
      {
        userId: 'member',
        collections: {
          nodes: {
            delete: state.deleteNode,
            insert: state.insertNode,
            forEach: (fn: (view: (typeof state.views)[number]) => void) =>
              state.views.forEach(fn),
          },
        },
      } as never
    }
  >
    <DatabaseContext.Provider
      value={
        {
          id: 'database-1',
          fields: [],
          canEdit,
          isLocked,
          toggleLock: state.toggleLock,
        } as never
      }
    >
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <DatabaseViews />
        </DndProvider>
      </QueryClientProvider>
    </DatabaseContext.Provider>
  </WorkspaceContext.Provider>
);

it('opens Canvas settings, cancels deletion, then deletes only the selected view', async () => {
  const rendered = render(content());
  fireEvent.click(screen.getByRole('button', { name: 'View settings' }));
  expect(screen.getByLabelText('View name')).toHaveValue('Canvas view');
  expect(screen.getByRole('button', { name: 'Lock database' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Delete view' }));
  let dialog = await screen.findByRole('alertdialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  expect(state.deleteNode).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'View settings' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete view' }));
  dialog = await screen.findByRole('alertdialog');
  fireEvent.click(
    within(dialog).getByRole('button', { name: 'Delete', exact: true })
  );
  expect(state.deleteNode).toHaveBeenCalledExactlyOnceWith('canvas-1');
  rendered.rerender(content());
  expect(screen.getByText('Table view is active')).toBeVisible();
});

it('hides deletion for viewers and when the database is locked', () => {
  const rendered = render(content(false));
  fireEvent.click(screen.getByRole('button', { name: 'View settings' }));
  expect(screen.getByLabelText('View name')).toHaveAttribute('readonly');
  expect(screen.queryByRole('button', { name: 'Delete view' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Unlock database' })).toBeNull();

  rendered.rerender(content(true, true));
  expect(screen.queryByRole('button', { name: 'Delete view' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Unlock database' }));
  expect(state.toggleLock).toHaveBeenCalledOnce();
});

it('keeps view creation available after deleting the last Canvas view', async () => {
  state.views = state.views.slice(0, 1);
  const rendered = render(content());
  fireEvent.click(screen.getByRole('button', { name: 'View settings' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete view' }));
  const dialog = await screen.findByRole('alertdialog');
  fireEvent.click(
    within(dialog).getByRole('button', { name: 'Delete', exact: true })
  );
  rendered.rerender(content());
  fireEvent.click(screen.getByRole('button', { name: 'Create view' }));
  const createDialog = await screen.findByRole('dialog');
  fireEvent.change(within(createDialog).getByLabelText('Name *'), {
    target: { value: 'Replacement table' },
  });
  fireEvent.click(within(createDialog).getByRole('button', { name: 'Create' }));
  await waitFor(() =>
    expect(state.insertNode).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'database_view',
        parentId: 'database-1',
        layout: 'table',
        name: 'Replacement table',
      }),
      expect.anything()
    )
  );
  rendered.rerender(content());
  expect(screen.getByText('Replacement table is active')).toBeVisible();
});
