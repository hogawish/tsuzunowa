import { act, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { TableViewBody } from '@colanode/ui/components/databases/tables/table-view-body';

type Row = { id: string };
const state = vi.hoisted(() => ({
  rows: [] as { id: string }[],
  isReady: true,
  hasNextPage: false,
  isFetchingNextPage: false,
  caughtUp: true as boolean | undefined,
  initial: true as boolean | undefined,
  written: [] as string[],
}));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: (namespace: string) => [
    namespace === 'sync.root'
      ? state.caughtUp
      : namespace === 'sync.root.initial'
        ? state.initial
        : undefined,
    vi.fn(),
  ],
}));
vi.mock('@colanode/ui/hooks/use-records-query', () => ({
  useRecordsQuery: () => ({
    data: state.rows,
    isReady: state.isReady,
    isError: false,
    hasNextPage: state.hasNextPage,
    isFetchingNextPage: state.isFetchingNextPage,
    fetchNextPage: vi.fn(),
  }),
}));
vi.mock('@colanode/ui/contexts/database-view', () => ({
  useDatabaseView: () => ({ id: 'view', filters: [], sorts: [] }),
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({ id: 'db', rootId: 'root', canEdit: true }),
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
  TableViewRow: ({ record }: { record: Row }) => (
    <button data-line onClick={() => state.written.push(record.id)}>
      {record.id}
    </button>
  ),
}));
vi.mock(
  '@colanode/ui/components/databases/tables/table-view-record-create-row',
  () => ({ TableViewRecordCreateRow: () => <div data-line>Add record</div> })
);

const LINE = 33;
/** jsdom has no layout: every row and every status line is one line high. */
const lines = () => [
  ...document.querySelectorAll('[data-line], [role="status"]'),
];
const topOf = (id: string) =>
  lines().findIndex((line) => line.textContent === id) * LINE;
const clickAt = (y: number) =>
  act(() => (lines()[Math.floor(y / LINE)] as HTMLElement).click());

const open = () => {
  const view = render(<TableViewBody />);
  return (change: Partial<typeof state>) => {
    Object.assign(state, change);
    view.rerender(<TableViewBody />);
  };
};

beforeEach(() => {
  Object.assign(state, {
    rows: [{ id: 'A' }, { id: 'B' }],
    isReady: true,
    hasNextPage: false,
    isFetchingNextPage: false,
    caughtUp: true,
    initial: true,
    written: [],
  });
});

it('puts a click in the row that was aimed at while a change arrives', () => {
  const change = open();
  const aim = topOf('B') + LINE / 2;
  // Every change anybody makes in the space does this for a moment.
  change({ caughtUp: false });
  clickAt(aim);
  change({ caughtUp: true });
  clickAt(aim);
  expect(state.written).toEqual(['B', 'B']);
});

it('still says below the rows that changes are on the way', () => {
  const change = open();
  change({ caughtUp: false });
  expect(screen.getAllByText(/2 rows so far · Syncing workspace/)).toHaveLength(
    1
  );
  change({ caughtUp: true });
  expect(screen.getByText('End of table · 2 rows')).toBeVisible();
});

it('says above the rows that the first read is unfinished, and keeps them there', () => {
  state.caughtUp = false;
  state.initial = false;
  const change = open();
  expect(screen.getAllByText(/Syncing workspace/)).toHaveLength(2);
  const before = topOf('B');
  change({ caughtUp: true, initial: true });
  expect(topOf('B')).toBe(before);
  expect(screen.queryByText(/Syncing workspace/)).toBeNull();
});

it('keeps the rows in place while more of them are read, and at the end', () => {
  state.hasNextPage = true;
  const change = open();
  expect(screen.getAllByRole('button', { name: 'Load more' })).toHaveLength(2);
  const before = topOf('B');
  change({ isFetchingNextPage: true });
  expect(topOf('B')).toBe(before);
  expect(document.querySelector('[data-export-file-loading]')).not.toBeNull();
  change({ isFetchingNextPage: false, caughtUp: false });
  expect(topOf('B')).toBe(before);
  change({
    caughtUp: true,
    hasNextPage: false,
    rows: [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
  });
  expect(topOf('B')).toBe(before);
});

it('offers rows past the first page below when they turn up later', () => {
  const change = open();
  const before = topOf('B');
  change({ hasNextPage: true });
  expect(topOf('B')).toBe(before);
  expect(screen.getAllByRole('button', { name: 'Load more' })).toHaveLength(1);
});

it('does not move what follows an empty table when a change arrives', () => {
  state.rows = [];
  const change = open();
  const before = lines().length;
  change({ caughtUp: false });
  expect(lines()).toHaveLength(before);
});
