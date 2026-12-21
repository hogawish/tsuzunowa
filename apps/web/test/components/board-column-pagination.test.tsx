import {
  BasicIndex,
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import { boardColumnOrderKey, moveRecordInOrder } from '@colanode/client/lib';
import type { LocalRecordNode } from '@colanode/client/types';
import { BoardViewColumnRecords } from '@colanode/ui/components/databases/boards/board-view-column-records';

const state = vi.hoisted(() => ({
  ids: Array.from(
    { length: 65 },
    (_, i) => 'card-' + String(i).padStart(3, '0')
  ),
  nodes: null as unknown,
  order: [] as string[],
  defaultRows: undefined as number | undefined,
  viewRows: undefined as number | undefined,
  canEdit: true,
  filters: [] as unknown[],
  filter: {
    id: 'column-filter',
    fieldId: 'name',
    type: 'field',
    operator: 'is_equal_to',
    value: 'match',
  },
  sorts: [],
  fields: [],
  execute: vi.fn(),
}));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [state.defaultRows, vi.fn()],
}));
vi.mock('@colanode/ui/contexts/database-view', () => ({
  useDatabaseView: () => ({
    id: 'view',
    filters: state.filters,
    sorts: state.sorts,
    rowsPerPage: state.viewRows,
    boardCardOrder: { '["group","match"]': state.order },
  }),
}));
vi.mock('@colanode/ui/contexts/board-view', () => ({
  useBoardView: () => ({
    field: { id: 'group' },
    columnValue: 'match',
    filter: state.filter,
  }),
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({
    id: 'db',
    role: 'editor',
    fields: state.fields,
    canEdit: state.canEdit,
  }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'reader',
    groupRoles: {},
    collections: { nodes: state.nodes },
  }),
}));
vi.mock('@colanode/ui/components/records/record-provider', () => ({
  RecordProvider: ({
    record,
    children,
  }: {
    record: LocalRecordNode;
    children: ReactNode;
  }) => (
    <div data-testid="card" data-id={record.id}>
      {record.id}
      {children}
    </div>
  ),
}));
vi.mock(
  '@colanode/ui/components/databases/boards/board-view-record-create-card',
  () => ({
    BoardViewRecordCreateCard: () => null,
  })
);
vi.mock(
  '@colanode/ui/components/databases/boards/board-view-record-card',
  () => ({
    BoardViewRecordCard: ({
      onReorder,
    }: {
      onReorder?: (id: string, anchor: string, side: 'before') => void;
    }) =>
      onReorder ? (
        <button
          type="button"
          onClick={() => void onReorder('card-049', 'card-000', 'before')}
        >
          Move card 49 first
        </button>
      ) : null,
  })
);

beforeEach(() => {
  state.order = [];
  state.defaultRows = undefined;
  state.viewRows = undefined;
  state.canEdit = true;
  state.execute.mockReset();
  state.execute.mockImplementation(async (input) => {
    state.order =
      moveRecordInOrder(
        state.order,
        input.visibleIds,
        input.recordId,
        input.anchorId,
        input.side
      ) ?? state.order;
    return { success: true };
  });
  Object.assign(window, { colanode: { executeMutation: state.execute } });
  state.nodes = createCollection(
    localOnlyCollectionOptions<LocalRecordNode>({
      getKey: (record) => record.id,
      defaultIndexType: BasicIndex,
      autoIndex: 'eager',
      initialData: state.ids.map(
        (id) =>
          ({
            id,
            type: 'record',
            databaseId: 'db',
            name: 'match',
            fields: {},
          }) as LocalRecordNode
      ),
    })
  );
});

const cards = () =>
  screen.queryAllByTestId('card').map((card) => card.getAttribute('data-id'));
const more = () => screen.getByRole('button', { name: 'Load more cards' });

it('lets even a viewer read all 65 cards from the default 25 at a time', async () => {
  state.canEdit = false;
  render(<BoardViewColumnRecords />);
  await waitFor(() => expect(cards()).toEqual(state.ids.slice(0, 25)));
  fireEvent.click(more());
  await waitFor(() => expect(cards()).toEqual(state.ids.slice(0, 50)));
  fireEvent.click(more());
  await waitFor(() => expect(cards()).toEqual(state.ids));
  expect(screen.queryByRole('button', { name: 'Load more cards' })).toBeNull();
});

it('reads saved cards before the property-sorted tail, including later IDs, and resets the first page when settings change', async () => {
  state.order = ['card-064', 'card-063', 'card-062'];
  const expected = [
    ...state.order,
    ...state.ids.filter((id) => !state.order.includes(id)),
  ];
  const rendered = render(<BoardViewColumnRecords />);
  await waitFor(() => expect(cards()).toEqual(expected.slice(0, 25)));
  fireEvent.click(more());
  await waitFor(() => expect(cards()).toEqual(expected.slice(0, 50)));
  state.viewRows = 10;
  rendered.rerender(<BoardViewColumnRecords />);
  await waitFor(() => expect(cards()).toEqual(expected.slice(0, 10)));
});

it('keeps the remaining cards reachable when an earlier saved prefix contains missing or filtered IDs', async () => {
  state.order = [
    ...Array.from({ length: 25 }, (_, i) => 'missing-' + i),
    'card-064',
  ];
  render(<BoardViewColumnRecords />);
  await waitFor(() => expect(more()).toBeEnabled());
  expect(cards()).toEqual([]);
  fireEvent.click(more());
  await waitFor(() =>
    expect(cards()).toEqual(['card-064', ...state.ids.slice(0, 24)])
  );
  const seen = cards();
  fireEvent.click(more());
  await waitFor(() => expect(cards()).toHaveLength(50));
  expect(cards().slice(0, seen.length)).toEqual(seen);
  fireEvent.click(more());
  await waitFor(() =>
    expect(cards()).toEqual(['card-064', ...state.ids.slice(0, 64)])
  );
});

it('retains the expanded page after first reorder and keeps the saved order after remount', async () => {
  const rendered = render(<BoardViewColumnRecords />);
  await waitFor(() => expect(cards()).toHaveLength(25));
  fireEvent.click(more());
  await waitFor(() => expect(cards()).toHaveLength(50));
  fireEvent.click(
    screen.getAllByRole('button', { name: 'Move card 49 first' })[0]!
  );
  await waitFor(() => expect(state.execute).toHaveBeenCalledOnce());
  expect(state.execute).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'board.card.reorder',
      visibleIds: state.ids.slice(0, 50),
      recordId: 'card-049',
      anchorId: 'card-000',
    })
  );
  expect(boardColumnOrderKey('group', 'match')).toBe('["group","match"]');
  rendered.rerender(<BoardViewColumnRecords />);
  const expected = ['card-049', ...state.ids.filter((id) => id !== 'card-049')];
  await waitFor(() => expect(cards()).toEqual(expected.slice(0, 50)));
  fireEvent.click(more());
  await waitFor(() => expect(cards()).toEqual(expected));
  rendered.unmount();
  render(<BoardViewColumnRecords />);
  await waitFor(() => expect(cards()).toEqual(expected.slice(0, 25)));
});
