import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { MatchingRecord } from '@colanode/client/queries';
import type { LocalRecordNode } from '@colanode/client/types';
import { TableViewBody } from '@colanode/ui/components/databases/tables/table-view-body';

const state = vi.hoisted(() => ({
  filters: [] as unknown[],
  hasNextPage: true,
  shared: false,
  nodes: undefined as unknown,
  query: vi.fn(),
  execute: vi.fn(),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'human',
    collections: { nodes: state.nodes },
  }),
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({
    id: 'db',
    role: 'editor',
    canEdit: true,
    shared: state.shared,
    fields: [{ id: 'note', type: 'text', name: 'Note', index: 'a0' }],
  }),
}));
vi.mock('@colanode/ui/contexts/database-view', () => ({
  useDatabaseView: () => ({
    id: 'view',
    layout: 'table',
    filters: state.filters,
    sorts: [],
    fields: [],
    nameWidth: 300,
  }),
}));
vi.mock('@colanode/ui/hooks/use-kept-values', () => ({
  useKeptValues: () => [],
}));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));
vi.mock('@colanode/ui/hooks/use-records-query', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRecordsQuery: () => ({
    data: ['Alpha', 'Beta'].map((name, index) => ({
      type: 'record',
      id: `${index}`,
      name,
      createdBy: 'other',
      fields: {},
    })),
    fetchNextPage: vi.fn(),
    hasNextPage: state.hasNextPage,
    isFetchingNextPage: false,
    isReady: true,
  }),
}));
vi.mock(
  '@colanode/ui/components/databases/tables/table-view-name-cell',
  () => ({
    TableViewNameCell: ({ record }: { record: LocalRecordNode }) => (
      <span>{record.name}</span>
    ),
  })
);
vi.mock('@colanode/ui/components/databases/tables/table-view-header', () => ({
  TableViewHeader: ({ selection }: { selection?: ReactNode }) => (
    <div>{selection}</div>
  ),
}));
vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    loading: vi.fn(),
    warning: vi.fn(),
    dismiss: vi.fn(),
  },
}));

const matching = (count: number): MatchingRecord[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `${index}`,
    name: `Row ${index}`,
    createdBy: 'other',
  }));

beforeEach(() => {
  state.filters = [];
  state.hasNextPage = true;
  state.shared = false;
  state.nodes = createCollection(
    localOnlyCollectionOptions<LocalRecordNode>({
      getKey: (value) => value.id,
      initialData: [],
    })
  );
  state.query.mockReset().mockResolvedValue(matching(1500));
  state.execute.mockReset().mockResolvedValue({ success: true, output: {} });
  Object.assign(window, {
    colanode: { executeQuery: state.query, executeMutation: state.execute },
  });
});

const selectLoaded = () =>
  fireEvent.click(screen.getByLabelText('Select loaded rows'));

it('offers the rows that were not read once all the others are selected', async () => {
  render(<TableViewBody />);
  fireEvent.click(screen.getByLabelText('Select Alpha'));
  await act(async () => {});
  expect(state.query).not.toHaveBeenCalled();

  fireEvent.click(screen.getByLabelText('Select Beta'));
  fireEvent.click(await screen.findByText('Select all 1,500 rows'));
  expect(await screen.findByText('1,500 selected')).toBeInTheDocument();
  expect(screen.queryByText(/^Select all/)).toBeNull();
  expect(state.query).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: 'record.matching.list', databaseId: 'db' })
  );

  selectLoaded();
  expect(screen.queryByRole('toolbar')).toBeNull();
});

it('says that a filter narrows them, and forgets them when it changes', async () => {
  state.filters = [
    {
      id: 'f',
      type: 'field',
      fieldId: 'note',
      operator: 'contains',
      value: 'x',
    },
  ];
  const view = render(<TableViewBody />);
  selectLoaded();
  fireEvent.click(await screen.findByText('Select all 1,500 matching rows'));
  await screen.findByText('1,500 selected');
  state.filters = [];
  view.rerender(<TableViewBody />);
  expect(screen.queryByRole('toolbar')).toBeNull();
});

it('leaves out a row that stopped matching before it is changed', async () => {
  state.query.mockResolvedValue(matching(3));
  render(<TableViewBody />);
  selectLoaded();
  fireEvent.click(await screen.findByText('Select all 3 rows'));
  await screen.findByText('3 selected');

  fireEvent.click(screen.getByText('Edit selected'));
  expect(screen.getByLabelText('Rows to change')).toHaveTextContent(
    'AlphaBetaRow 2'
  );
  fireEvent.change(screen.getByLabelText('Field to edit'), {
    target: { value: 'note' },
  });
  fireEvent.change(screen.getByLabelText('New value'), {
    target: { value: 'done' },
  });
  state.query.mockResolvedValue(matching(2));
  fireEvent.click(screen.getByText('Apply to 3 rows'));
  await waitFor(() => expect(state.execute).toHaveBeenCalled());
  await act(async () => {});
  expect(JSON.stringify(state.execute.mock.calls)).not.toContain('"2"');
});

it('offers nothing when every row is read, or in a shared database', async () => {
  state.hasNextPage = false;
  const view = render(<TableViewBody />);
  selectLoaded();
  await act(async () => {});
  expect(state.query).not.toHaveBeenCalled();
  view.unmount();

  state.hasNextPage = true;
  state.shared = true;
  render(<TableViewBody />);
  selectLoaded();
  await act(async () => {});
  expect(state.query).not.toHaveBeenCalled();
});
