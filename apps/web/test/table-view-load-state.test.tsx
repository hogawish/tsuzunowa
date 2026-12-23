import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { TableViewBody } from '@colanode/ui/components/databases/tables/table-view-body';

const state = vi.hoisted(() => ({
  data: [] as { id: string }[],
  isReady: false,
  isError: false,
  isAwaitingRows: false,
  initial: undefined as boolean | undefined,
  hasNextPage: false,
  isFetchingNextPage: false,
  fetchNextPage: vi.fn(),
}));
const manual = vi.hoisted(() => ({
  enabled: false,
  ranked: { isReady: false, isError: false },
  unranked: { isReady: false, isError: false },
}));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: (ns: string) => [
    ns === 'sync.root.initial'
      ? state.initial
      : ns === 'sync.root' && state.isAwaitingRows
        ? false
        : undefined,
    vi.fn(),
  ],
}));
vi.mock('@colanode/ui/hooks/use-records-query', () => ({
  useRecordsQuery: (
    _filters: unknown,
    _sorts: unknown,
    _count?: number,
    ids?: { mode: 'include' | 'exclude' }
  ) =>
    ids
      ? {
          ...state,
          ...(ids.mode === 'include' ? manual.ranked : manual.unranked),
        }
      : state,
}));
vi.mock('@colanode/ui/contexts/database-view', () => ({
  useDatabaseView: () => ({
    filters: [],
    sorts: [],
    manualSort: manual.enabled,
  }),
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({ id: 'db', canEdit: true }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'member' }),
}));
vi.mock('@colanode/ui/components/databases/tables/table-bulk-actions', () => ({
  TableBulkActions: () => null,
}));
vi.mock('@colanode/ui/components/databases/tables/table-view-header', () => ({
  TableViewHeader: () => null,
}));
vi.mock('@colanode/ui/components/databases/tables/table-view-row', () => ({
  TableViewRow: () => null,
}));

it('shows loading, failure and a confirmed empty result separately', () => {
  const view = render(<TableViewBody />);
  expect(screen.getByRole('status')).toHaveTextContent('Loading records');
  expect(screen.queryByText('No records')).toBeNull();
  state.isError = true;
  view.rerender(<TableViewBody />);
  expect(screen.getByRole('alert')).toHaveTextContent('Could not load records');
  expect(screen.queryByText('No records')).toBeNull();
  state.isError = false;
  state.isReady = true;
  view.rerender(<TableViewBody />);
  expect(screen.getByText('No records')).toBeVisible();
  expect(screen.queryByRole('status')).toBeNull();
});

it('does not call a table empty while its rows are still on the way', () => {
  state.isReady = true;
  state.isAwaitingRows = true;
  state.initial = false;
  const view = render(<TableViewBody />);
  expect(screen.getByText('Loading records…')).toBeVisible();
  expect(screen.getAllByText('Syncing workspace…').length).toBeGreaterThan(0);
  expect(
    view.container.querySelector('[data-export-file-loading]')
  ).not.toBeNull();
  expect(screen.queryByText('No records')).toBeNull();
  for (const completed of [true, undefined]) {
    state.initial = completed;
    view.rerender(<TableViewBody />);
    expect(
      view.container.querySelector('[data-export-file-loading]')
    ).toBeNull();
    expect(screen.getByText('No records')).toBeVisible();
  }
  state.isAwaitingRows = false;
  view.rerender(<TableViewBody />);
  expect(screen.getByText('No records')).toBeVisible();
});

it('exports locally complete rows offline but waits for an unfinished first page', () => {
  state.data = [{ id: 'local' }];
  state.isReady = true;
  state.isAwaitingRows = true;
  state.initial = false;
  const view = render(<TableViewBody />);
  const loading = () =>
    view.container.querySelector('[data-export-file-loading]');
  expect(loading()).not.toBeNull();
  state.initial = true;
  view.rerender(<TableViewBody />);
  expect(loading()).toBeNull();
  state.initial = undefined;
  view.rerender(<TableViewBody />);
  expect(loading()).toBeNull();
  state.data = [];
  state.isAwaitingRows = false;
});

it('waits for both manual-order queries and shows a failure from either query', () => {
  manual.enabled = true;
  const view = render(<TableViewBody />);
  manual.unranked.isReady = true;
  view.rerender(<TableViewBody />);
  expect(screen.getByRole('status')).toHaveTextContent('Loading records');
  expect(screen.queryByText('No records')).toBeNull();

  manual.ranked.isError = true;
  view.rerender(<TableViewBody />);
  expect(screen.getByRole('alert')).toHaveTextContent('Could not load records');
  expect(screen.queryByText('No records')).toBeNull();

  manual.ranked.isError = false;
  manual.ranked.isReady = true;
  manual.unranked.isError = true;
  view.rerender(<TableViewBody />);
  expect(screen.getByRole('alert')).toHaveTextContent('Could not load records');

  manual.unranked.isError = false;
  view.rerender(<TableViewBody />);
  expect(screen.getByText('No records')).toBeVisible();
  expect(screen.queryByRole('status')).toBeNull();
});
