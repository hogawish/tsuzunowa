import {
  BasicIndex,
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { type ComponentProps, useContext } from 'react';
import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { RankedRecordsQueryInput } from '@colanode/client/queries';
import type {
  LocalDatabaseViewNode,
  LocalNode,
  LocalRecordNode,
} from '@colanode/client/types';
import { SpecialId, databaseViewAttributesSchema } from '@colanode/core';
import { TableSelectionContext } from '@colanode/ui/components/databases/tables/table-selection';
import { View } from '@colanode/ui/components/databases/view';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import {
  type DatabaseViewContext,
  useDatabaseView,
} from '@colanode/ui/contexts/database-view';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

const TOTAL = 60;
const CHOSEN = ['row-40', 'row-05'];

const seen = vi.hoisted(() => ({ view: null as unknown }));

vi.mock(import('@tanstack/react-router'), async (original) => ({
  ...(await original()),
  useNavigate: () => vi.fn(),
}));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));
vi.mock('@colanode/ui/components/databases/database-record-link', () => ({
  DatabaseRecordLink: ({ recordId }: { recordId: string }) => (
    <div data-testid="row">{recordId}</div>
  ),
}));
vi.mock('@colanode/ui/components/databases/tables/table-view-row', () => ({
  TableViewRow: ({ record }: { record: LocalRecordNode }) => {
    const selection = useContext(TableSelectionContext);
    return (
      <>
        <button
          aria-label={'Select ' + record.id}
          onClick={() => selection?.toggle(record)}
        />
        <div data-testid="row">{record.id}</div>
      </>
    );
  },
}));
vi.mock('@colanode/ui/components/databases/tables/table-view-header', () => ({
  TableViewHeader: ({ selection }: { selection: React.ReactNode }) => (
    <>{selection}</>
  ),
}));
vi.mock('@colanode/ui/components/databases/galleries/gallery-cover', () => ({
  GalleryCover: () => null,
}));
// The toolbar beside the filters is not under test. This stands in for it to
// expose what every layout is given.
vi.mock('@colanode/ui/components/databases/view-tabs', () => ({
  ViewTabs: () => {
    seen.view = useDatabaseView();
    return null;
  },
}));
vi.mock('@colanode/ui/components/databases/view-settings', () => ({
  ViewSettings: () => null,
}));
vi.mock('@colanode/ui/components/databases/galleries/gallery-settings', () => ({
  GallerySettings: () => null,
}));
vi.mock('@colanode/ui/components/databases/view-fullscreen-button', () => ({
  ViewFullscreenButton: () => null,
}));

const id = (index: number) => 'row-' + String(index).padStart(2, '0');

const setup = ({
  view: attributes = {},
  database: access = {},
  total = TOTAL,
}: {
  total?: number;
  view?: Partial<LocalDatabaseViewNode>;
  database?: Partial<ComponentProps<typeof DatabaseContext.Provider>['value']>;
} = {}) => {
  const rows = Array.from(
    { length: total },
    (_, index) =>
      ({
        id: id(index),
        type: 'record',
        databaseId: 'db',
        name: 'Name ' + id(index),
        fields: {},
      }) as LocalRecordNode
  );
  const nodes = createCollection(
    localOnlyCollectionOptions<LocalNode>({
      getKey: (node) => node.id,
      defaultIndexType: BasicIndex,
      autoIndex: 'eager',
      initialData: [
        ...rows,
        {
          id: 'view',
          type: 'database_view',
          parentId: 'db',
          name: 'Imported view 1',
          layout: 'table',
          index: 'a0',
          manualSort: true,
          manualRowOrder: CHOSEN,
          recordIds: CHOSEN,
          ...attributes,
        } as LocalDatabaseViewNode,
      ],
    })
  );
  // A name search is answered by the local worker.
  const executeQuery = vi.fn(async (input: RankedRecordsQueryInput) =>
    rows
      .filter((row) => row.name.includes(input.keyword ?? ''))
      .slice(0, input.limit)
  );
  vi.stubGlobal('colanode', { executeQuery });
  vi.stubGlobal('eventBus', { subscribe: vi.fn(), unsubscribe: vi.fn() });

  const readView = () => nodes.get('view') as LocalDatabaseViewNode;
  const workspace = {
    userId: 'user',
    groupRoles: {},
    collections: { nodes },
  } as unknown as ComponentProps<typeof WorkspaceContext.Provider>['value'];
  const database = {
    id: 'db',
    rootId: 'root',
    role: 'editor',
    fields: [],
    canEdit: true,
    canCreateRecord: true,
    isLocked: false,
    ...access,
  } as unknown as ComponentProps<typeof DatabaseContext.Provider>['value'];
  const tree = () => (
    <QueryClientProvider client={new QueryClient()}>
      <DndProvider backend={HTML5Backend}>
        <WorkspaceContext.Provider value={workspace}>
          <DatabaseContext.Provider value={database}>
            <View view={readView()} />
          </DatabaseContext.Provider>
        </WorkspaceContext.Provider>
      </DndProvider>
    </QueryClientProvider>
  );
  const screenTree = render(tree());
  const subscription = nodes.subscribeChanges(() =>
    screenTree.rerender(tree())
  );
  return {
    nodes,
    readView,
    executeQuery,
    stop: () => subscription.unsubscribe(),
  };
};

const shownRows = () =>
  screen.queryAllByTestId('row').map((row) => row.textContent);
const open = (name: RegExp) =>
  fireEvent.click(screen.getByRole('button', { name }));
const openTab = (name: RegExp) =>
  fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0 });
const listed = () =>
  within(screen.getByRole('tabpanel'))
    .queryAllByRole('listitem')
    .map((row) => row.querySelector('span')?.textContent);

beforeEach(() => {
  // The field list scrolls to its active item, which jsdom cannot do.
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      thresholds = [0];
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('keeps a stored view without the new setting valid and narrowed', () => {
  const stored = {
    type: 'database_view',
    parentId: 'db',
    name: 'Imported view 1',
    layout: 'table',
    index: 'a0',
    recordIds: CHOSEN,
  };
  expect(databaseViewAttributesSchema.parse(stored)).toEqual(stored);
  expect(
    databaseViewAttributesSchema.parse({ ...stored, recordIdsEnabled: false })
  ).toEqual({ ...stored, recordIdsEnabled: false });
});

it('turns the selection off and on again without losing the chosen rows', async () => {
  const { readView } = setup();
  await waitFor(() => expect(shownRows()).toEqual(CHOSEN));

  open(/Only chosen rows \(2\)/);
  fireEvent.click(screen.getByRole('checkbox', { name: /only chosen rows/i }));

  // The saved order comes first and everything else follows it, still one
  // ordinary page at a time.
  await waitFor(() => expect(shownRows()).toHaveLength(25));
  expect(shownRows().slice(0, 4)).toEqual([...CHOSEN, 'row-00', 'row-01']);
  expect(readView()).toMatchObject({
    recordIds: CHOSEN,
    recordIdsEnabled: false,
  });
  expect(screen.getByText('Chosen rows: off (2)')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('checkbox', { name: /only chosen rows/i }));
  await waitFor(() => expect(shownRows()).toEqual(CHOSEN));
  expect(readView().recordIds).toEqual(CHOSEN);
});

it.each(['table', 'list', 'gallery'] as const)(
  'applies the selection to the %s layout only while it is on',
  async (layout) => {
    setup({ view: { layout } });
    await waitFor(() => expect(shownRows().sort()).toEqual([...CHOSEN].sort()));
    cleanup();
    setup({ view: { layout, recordIdsEnabled: false } });
    await waitFor(() => expect(shownRows()).toHaveLength(25));
  }
);

it('lists the hidden rows a page at a time and moves rows in and out', async () => {
  const { readView } = setup();
  await waitFor(() => expect(shownRows()).toEqual(CHOSEN));
  open(/Only chosen rows/);
  await waitFor(() => expect(listed()).toHaveLength(2));

  openTab(/Hidden rows/);
  await waitFor(() => expect(listed()).toHaveLength(25));
  expect(listed()).not.toContain('Name row-05');
  open(/Load more rows/);
  await waitFor(() => expect(listed()).toHaveLength(50));

  open(/Add Name row-00/);
  await waitFor(() => expect(shownRows()).toEqual([...CHOSEN, 'row-00']));
  expect(listed()).not.toContain('Name row-00');

  openTab(/Chosen \(3\)/);
  await waitFor(() => expect(listed()).toHaveLength(3));
  open(/Remove Name row-40/);
  await waitFor(() => expect(shownRows()).toEqual(['row-05', 'row-00']));
  expect(readView().recordIds).toEqual(['row-05', 'row-00']);
});

it('finds a hidden row by name without searching the table itself', async () => {
  const { executeQuery } = setup();
  open(/Only chosen rows/);
  openTab(/Hidden rows/);
  const input = screen.getByLabelText('Search rows by name');
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: 'row-3' } });
  fireEvent.compositionEnd(input);
  fireEvent.change(input, {
    target: { value: 'row-33' },
  });
  expect(executeQuery).not.toHaveBeenCalled();
  await waitFor(() => expect(listed()).toEqual(['Name row-33']));
  expect(executeQuery).toHaveBeenCalledTimes(1);
  expect(executeQuery.mock.calls.at(-1)?.[0]).toMatchObject({
    keyword: 'row-33',
    limit: 26,
  });
  expect(shownRows()).toEqual(CHOSEN);
});

it('says when a chosen row no longer exists', async () => {
  setup({ view: { recordIds: [...CHOSEN, 'deleted-row'] } });
  open(/Only chosen rows \(3\)/);
  expect(
    await screen.findByText(/1 chosen row is not available/)
  ).toBeInTheDocument();
});

it.each([
  ['a reader', { canEdit: false }],
  ['a locked database', { isLocked: true }],
])('shows but does not change the selection for %s', async (_, access) => {
  const { readView } = setup({ database: access });
  open(/Only chosen rows \(2\)/);
  const toggle = screen.getByRole('checkbox', { name: /only chosen rows/i });
  expect(toggle).toBeDisabled();
  await waitFor(() => expect(listed()).toHaveLength(2));
  expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
  openTab(/Hidden rows/);
  await waitFor(() => expect(listed()).toHaveLength(25));
  expect(screen.queryByRole('button', { name: /^Add Name / })).toBeNull();
  expect(readView().recordIdsEnabled).toBeUndefined();
});

it.each([
  { enabled: undefined, added: true },
  { enabled: false, added: false },
])(
  'adds a new row to the selection only while it is on ($enabled)',
  async ({ enabled, added }) => {
    const { nodes, readView } = setup({ view: { recordIdsEnabled: enabled } });
    const before = new Set(nodes.keys());
    (
      seen.view as ComponentProps<typeof DatabaseViewContext.Provider>['value']
    ).createRecord();
    const created = [...nodes.keys()].find((key) => !before.has(key));
    expect(created).toBeDefined();
    // The row is added once it is saved. Give the other case the same time.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readView().recordIds).toEqual(added ? [...CHOSEN, created] : CHOSEN);
  }
);

it('shows nothing for an ordinary view or to a guest of a shared page', () => {
  setup({ view: { recordIds: undefined } });
  expect(screen.queryByText(/chosen rows/i)).toBeNull();
  cleanup();
  setup({ database: { shared: true, canEdit: false } });
  expect(screen.queryByText(/chosen rows/i)).toBeNull();
});

it('keeps bulk selection local to the loaded page and clears it on a chosen scope change', async () => {
  const { readView } = setup();
  await waitFor(() => expect(shownRows()).toEqual(CHOSEN));
  const select = () =>
    screen.getByRole('checkbox', { name: 'Select loaded rows' });
  fireEvent.click(select());
  expect(select()).toBeChecked();
  open(/Only chosen rows/);
  fireEvent.click(screen.getByRole('checkbox', { name: /only chosen rows/i }));
  await waitFor(() => expect(shownRows()).toHaveLength(25));
  expect(select()).not.toBeChecked();
  expect(readView().recordIds).toEqual(CHOSEN);
  fireEvent.click(select());
  expect(select()).toBeChecked();
  fireEvent.click(screen.getAllByRole('button', { name: 'Load more' })[0]!);
  await waitFor(() => expect(shownRows()).toHaveLength(50));
  expect(select()).toHaveAttribute('aria-checked', 'mixed');
  expect(readView().recordIds).toEqual(CHOSEN);
});

it('honors a saved name filter on hidden candidates even after turning the restriction off', async () => {
  setup({
    view: {
      manualSort: false,
      filters: {
        f: {
          id: 'f',
          type: 'field',
          fieldId: SpecialId.Name,
          operator: 'contains',
          value: 'row-0',
        },
      },
    },
  });
  await waitFor(() => expect(shownRows()).toEqual(['row-05']));
  open(/Only chosen rows/);
  openTab(/Hidden rows/);
  await waitFor(() => expect(listed()).toHaveLength(9));
  expect(listed().every((name) => name?.startsWith('Name row-0'))).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: /only chosen rows/i }));
  await waitFor(() => expect(shownRows()).toHaveLength(10));
  expect(listed()).toHaveLength(9);
});

it('pages a large hidden list without rendering the full database', async () => {
  setup({ total: 2002 });
  open(/Only chosen rows/);
  openTab(/Hidden rows/);
  await waitFor(() => expect(listed()).toHaveLength(25));
  open(/Load more rows/);
  await waitFor(() => expect(listed()).toHaveLength(50));
  expect(shownRows()).toEqual(CHOSEN);
}, 15000);

const ordinary = {
  recordIds: undefined,
  manualSort: false,
  manualRowOrder: undefined,
};
const tick = (...ids: string[]) =>
  ids.forEach((row) =>
    fireEvent.click(screen.getByRole('button', { name: 'Select ' + row }))
  );

it('narrows an ordinary view to the ticked rows after saying it is for everyone', async () => {
  const { readView } = setup({ view: ordinary });
  await waitFor(() => expect(shownRows()).toHaveLength(25));
  tick('row-03', 'row-07');
  open(/Show only selected/);
  expect(screen.getByText(/everyone using it/)).toBeInTheDocument();
  expect(readView().recordIds).toBeUndefined();

  open(/^Show only 2 rows$/);
  await waitFor(() => expect(shownRows()).toEqual(['row-03', 'row-07']));
  expect(readView()).toMatchObject({
    recordIds: ['row-03', 'row-07'],
    recordIdsEnabled: true,
  });
  expect(screen.getByText('Only chosen rows (2)')).toBeInTheDocument();
  expect(screen.queryByRole('toolbar')).toBeNull();
});

it('asks whether to add to or replace a list that is turned off', async () => {
  const off = { ...ordinary, recordIds: CHOSEN, recordIdsEnabled: false };
  const { readView } = setup({ view: off });
  await waitFor(() => expect(shownRows()).toHaveLength(25));
  tick('row-01', 'row-05');
  open(/Show only selected/);
  expect(
    screen.getByText(/list of 2 rows, turned off.*takes 1 row off/)
  ).toBeInTheDocument();
  open(/^Add to the list \(3 rows\)$/);
  await waitFor(() => expect(shownRows()).toHaveLength(3));
  expect(readView()).toMatchObject({
    recordIds: [...CHOSEN, 'row-01'],
    recordIdsEnabled: true,
  });

  cleanup();
  const second = setup({ view: off });
  await waitFor(() => expect(shownRows()).toHaveLength(25));
  tick('row-01', 'row-05');
  open(/Show only selected/);
  open(/^Replace the list \(2 rows\)$/);
  await waitFor(() => expect(shownRows()).toEqual(['row-01', 'row-05']));
  expect(second.readView().recordIds).toEqual(['row-01', 'row-05']);
});

it('says what leaves the list when a narrowed view is narrowed further', async () => {
  const { readView } = setup();
  await waitFor(() => expect(shownRows()).toEqual(CHOSEN));
  tick('row-05');
  open(/Show only selected/);
  expect(screen.queryByRole('button', { name: /Add to the list/ })).toBeNull();
  expect(screen.getByText(/takes 1 row off the list/)).toBeInTheDocument();
  open(/^Replace the list \(1 row\)$/);
  await waitFor(() => expect(shownRows()).toEqual(['row-05']));
  expect(readView().recordIds).toEqual(['row-05']);
});

const startFromFilters = async () => {
  fireEvent.click(
    document.querySelector('.lucide-funnel, .lucide-filter')!.closest('button')!
  );
  fireEvent.click(await screen.findByText('Chosen rows'));
};

it.each(['table', 'board', 'calendar', 'canvas', 'gallery', 'list'] as const)(
  'starts from the filters of a %s without ever emptying the view',
  async (layout) => {
    const { readView } = setup({ view: { ...ordinary, layout } });
    await startFromFilters();
    // Nothing is saved until a row is picked, and there is nothing to turn on.
    expect(readView().recordIds).toBeUndefined();
    const toggle = await screen.findByRole('checkbox', {
      name: 'Show only chosen rows',
    });
    expect(toggle).toBeDisabled();
    expect(
      screen.queryByRole('button', { name: /Remove chosen rows/ })
    ).toBeNull();

    await waitFor(() => expect(listed()).toHaveLength(25));
    open(/Add Name row-02/);
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(readView()).toMatchObject({
      recordIds: ['row-02'],
      recordIdsEnabled: false,
    });
    fireEvent.click(toggle);
    await waitFor(() => expect(readView().recordIdsEnabled).toBe(true));
    expect((seen.view as { recordIds?: readonly string[] }).recordIds).toEqual([
      'row-02',
    ]);
  }
);

it('leaves the view as it was when no row is picked', async () => {
  const { readView } = setup({ view: ordinary });
  const before = readView();
  await startFromFilters();
  await screen.findByRole('checkbox', { name: 'Show only chosen rows' });
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  await waitFor(() =>
    expect(screen.queryByText(/Chosen rows: off/)).toBeNull()
  );
  expect(readView()).toEqual(before);
});

it('offers chosen rows even when every column has a filter', async () => {
  setup({
    view: {
      ...ordinary,
      filters: {
        f: {
          id: 'f',
          type: 'field',
          fieldId: SpecialId.Name,
          operator: 'contains',
          value: 'row',
        },
      },
    },
  });
  fireEvent.click(
    document.querySelector('.lucide-funnel, .lucide-filter')!.closest('button')!
  );
  fireEvent.click(await screen.findByText('Add filter'));
  expect(await screen.findByText('Chosen rows')).toBeInTheDocument();
});

it('turns the view back into an ordinary one only after a second click', async () => {
  const { readView } = setup();
  open(/Only chosen rows/);
  open(/Remove chosen rows from this view/);
  expect(readView().recordIds).toEqual(CHOSEN);
  open(/^Remove list$/);
  await waitFor(() => expect(shownRows()).toHaveLength(25));
  expect(readView().recordIds).toBeUndefined();
  expect(readView().recordIdsEnabled).toBeUndefined();
  expect(screen.queryByText(/chosen rows/i)).toBeNull();
});

it.each([
  ['a reader', { canEdit: false }],
  ['a locked database', { isLocked: true }],
  ['a guest of a shared page', { canEdit: true, shared: true }],
])('offers no way to start or remove a selection to %s', async (_, access) => {
  setup({ view: ordinary, database: access as { canEdit: boolean } });
  await waitFor(() => expect(shownRows()).toHaveLength(25));
  tick('row-03');
  const action = screen.queryByRole('button', { name: /Show only selected/ });
  if (action) expect(action).toBeDisabled();
  fireEvent.click(
    document.querySelector('.lucide-funnel, .lucide-filter')!.closest('button')!
  );
  await screen.findByPlaceholderText('Search fields...');
  expect(screen.queryByText('Chosen rows')).toBeNull();
  cleanup();
  setup({ database: access as { canEdit: boolean } });
  if (screen.queryByRole('button', { name: /Only chosen rows/ }))
    open(/Only chosen rows/);
  expect(
    screen.queryByRole('button', { name: /Remove chosen rows/ })
  ).toBeNull();
});

it('shows chosen rows at once however late they come in a saved order', async () => {
  const order = Array.from({ length: TOTAL }, (_, index) => id(index));
  setup({
    view: {
      manualSort: true,
      manualRowOrder: order,
      recordIds: ['row-58', 'row-55'],
    },
  });
  await waitFor(() => expect(shownRows()).toEqual(['row-55', 'row-58']));
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
});
