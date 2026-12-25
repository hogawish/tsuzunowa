import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { databaseViewAttributesSchema } from '@colanode/core/registry/nodes/database-view';
import { ListView } from '@colanode/ui/components/databases/list-view';

const state = vi.hoisted(() => ({
  shared: false,
  create: vi.fn(),
  more: vi.fn(),
  query: vi.fn(),
  filters: [{ id: 'filter' }],
  sorts: [{ id: 'sort' }],
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({
    shared: state.shared,
    canCreateRecord: true,
    role: 'editor',
  }),
}));
vi.mock('@colanode/ui/contexts/database-view', () => ({
  useDatabaseView: () => ({
    filters: state.filters,
    sorts: state.sorts,
    fields: [{ field: { id: 'status', name: 'Status' } }],
    createRecord: state.create,
  }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'user', groupRoles: {} }),
}));
vi.mock('@colanode/ui/hooks/use-rows-per-page', () => ({
  useRowsPerPage: () => 50,
}));
vi.mock('@colanode/ui/hooks/use-records-query', () => ({
  useRecordsQuery: state.query,
}));
vi.mock('@colanode/ui/components/databases/database-record-link', () => ({
  DatabaseRecordLink: ({
    recordId,
    children,
  }: {
    recordId: string;
    children: React.ReactNode;
  }) => <button data-record={recordId}>{children}</button>,
}));
vi.mock('@colanode/ui/components/records/record-provider', () => ({
  RecordProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@colanode/ui/components/records/record-field-value', () => ({
  RecordFieldValue: ({ readOnly }: { readOnly: boolean }) => (
    <span>{readOnly ? 'Read only' : 'Editable'}</span>
  ),
}));
vi.mock('@colanode/ui/components/databases/view-tabs', () => ({
  ViewTabs: () => null,
}));
vi.mock('@colanode/ui/components/databases/view-field-settings', () => ({
  ViewFieldSettings: () => null,
}));
vi.mock('@colanode/ui/components/databases/view-settings', () => ({
  ViewSettings: () => null,
}));
vi.mock('@colanode/ui/components/databases/view-fullscreen-button', () => ({
  ViewFullscreenButton: () => null,
}));
vi.mock('@colanode/ui/components/databases/search/view-filter-button', () => ({
  ViewFilterButton: () => null,
}));
vi.mock('@colanode/ui/components/databases/search/view-sort-button', () => ({
  ViewSortButton: () => null,
}));
vi.mock('@colanode/ui/components/databases/search/view-search-bar', () => ({
  ViewSearchBar: () => null,
}));

beforeEach(() => {
  state.shared = false;
  vi.clearAllMocks();
  state.query.mockReturnValue({
    data: [
      { id: 'row-1', name: 'First' },
      { id: 'row-2', name: 'Second' },
    ],
    isReady: true,
    hasNextPage: true,
    fetchNextPage: state.more,
  });
});

it('uses existing filters and sort, displays the returned rows, and reads another page only on request', () => {
  const { container } = render(<ListView />);
  expect(state.query.mock.calls[0]!.slice(0, 2)).toEqual([
    state.filters,
    state.sorts,
  ]);
  expect(
    [...container.querySelectorAll('[data-record]')].map((row) =>
      row.getAttribute('data-record')
    )
  ).toEqual(['row-1', 'row-2']);
  expect(screen.getAllByText('Read only')).toHaveLength(2);
  expect(state.more).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Load more records' }));
  expect(state.more).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Add record' }));
  expect(state.create).toHaveBeenCalledTimes(1);
});

it('keeps shared rows readable without allowing creation', () => {
  state.shared = true;
  render(<ListView />);
  expect(screen.getByRole('button', { name: 'First' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Add record' })).toBeNull();
});

it('accepts list as a saved database view without weakening legacy schemas', () => {
  for (const layout of [
    'table',
    'board',
    'calendar',
    'canvas',
    'gallery',
    'list',
  ]) {
    expect(
      databaseViewAttributesSchema.shape.layout.safeParse(layout).success
    ).toBe(true);
  }
  expect(
    databaseViewAttributesSchema.shape.layout.safeParse('unknown').success
  ).toBe(false);
});
