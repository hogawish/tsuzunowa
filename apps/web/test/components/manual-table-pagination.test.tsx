import {
  BasicIndex,
  type Collection,
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { LocalRecordNode } from '@colanode/client/types';
import { TableViewBody } from '@colanode/ui/components/databases/tables/table-view-body';

const fixture = vi.hoisted(() => ({
  order: Array.from({ length: 350 }, (_, index) => 'record-' + index),
  manualSort: true,
  defaultRows: 100 as number | undefined,
  viewRows: undefined as number | undefined,
  matches: new Set<string>(),
  nodes: null as unknown,
  filters: [
    {
      id: 'filter',
      fieldId: 'name',
      type: 'field',
      operator: 'is_equal_to',
      value: 'match',
    },
  ],
  sorts: [],
  fields: [],
  sizes: [] as number[],
  tailSizes: [] as number[],
  ready: true,
  rootCaughtUp: true,
  blockAfter: 0,
  tail: ['tail-record'],
}));

vi.mock('@colanode/client/lib', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@colanode/client/lib')>()),
  orderRecordIds: (ids: string[], order: string[]) =>
    order.filter((id) => ids.includes(id)),
}));
vi.mock('@colanode/ui/contexts/database-view', () => ({
  useDatabaseView: () => ({
    id: 'view',
    rowsPerPage: fixture.viewRows,
    manualSort: fixture.manualSort,
    manualRowOrder: fixture.order,
    filters: fixture.filters,
    sorts: fixture.sorts,
  }),
}));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: (namespace: string) => [
    namespace === 'sync.root' ? fixture.rootCaughtUp : fixture.defaultRows,
    vi.fn(),
  ],
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'user',
    collections: { nodes: fixture.nodes },
  }),
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({
    id: 'db',
    rootId: 'root',
    canEdit: false,
    fields: fixture.fields,
  }),
}));
vi.mock('@colanode/ui/components/databases/tables/table-bulk-actions', () => ({
  TableBulkActions: () => null,
}));
vi.mock('@colanode/ui/components/databases/tables/table-view-header', () => ({
  TableViewHeader: () => null,
}));
vi.mock('@colanode/ui/components/databases/tables/table-view-row', () => ({
  TableViewRow: ({ record }: { record: { id: string } }) => (
    <div data-testid="record">{record.id}</div>
  ),
}));
vi.mock('@colanode/ui/components/ui/checkbox', () => ({
  Checkbox: () => null,
}));
vi.mock('@colanode/ui/hooks/use-records-query', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@colanode/ui/hooks/use-records-query')
    >();
  return {
    useRecordsQuery: (...args: Parameters<typeof actual.useRecordsQuery>) => {
      const result = actual.useRecordsQuery(...args);
      const ids = args[3];
      if (ids?.mode === 'exclude') fixture.tailSizes.push(args[2] ?? 0);
      if (ids?.mode === 'include' && ids.values.length > 0) {
        fixture.sizes.push(ids.values.length);
        if (!fixture.ready && ids.values.length >= fixture.blockAfter) {
          return { ...result, data: [], isLoading: true, isReady: false };
        }
      }
      return result;
    },
  };
});

function loadRows() {
  fixture.nodes = createCollection(
    localOnlyCollectionOptions<LocalRecordNode>({
      getKey: (record) => record.id,
      defaultIndexType: BasicIndex,
      autoIndex: 'eager',
      initialData: [...fixture.order, ...fixture.tail].map(
        (id) =>
          ({
            id,
            type: 'record',
            databaseId: 'db',
            name:
              fixture.matches.has(id) || fixture.tail.includes(id)
                ? 'match'
                : 'excluded',
            fields: {},
          }) as LocalRecordNode
      ),
    })
  );
}

// Model native IntersectionObserver: a target gets an initial notification
// when observed. An unchanged intersection does not send another one.
const observations = new Map<
  Element,
  { callback: IntersectionObserverCallback; observer: IntersectionObserver }
>();

class Observer {
  thresholds = [0];
  constructor(private callback: IntersectionObserverCallback) {}
  observe(target: Element) {
    observations.set(target, {
      callback: this.callback,
      observer: this as unknown as IntersectionObserver,
    });
  }
  unobserve(target: Element) {
    observations.delete(target);
  }
  disconnect() {
    for (const [target, entry] of observations) {
      if (entry.observer === (this as unknown as IntersectionObserver))
        observations.delete(target);
    }
  }
}

beforeEach(() => {
  fixture.order = Array.from({ length: 350 }, (_, index) => 'record-' + index);
  fixture.manualSort = true;
  fixture.defaultRows = 100;
  fixture.viewRows = undefined;
  fixture.matches = new Set();
  fixture.sizes = [];
  fixture.tailSizes = [];
  fixture.ready = true;
  fixture.rootCaughtUp = true;
  fixture.blockAfter = 0;
  fixture.tail = ['tail-record'];
  observations.clear();
  vi.stubGlobal('IntersectionObserver', Observer);
});

// Pagination covers the loaded order, including records outside the viewport.
const loaded = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock(
  '@colanode/ui/components/databases/tables/table-window',
  async (original) => {
    const actual =
      await original<
        typeof import('@colanode/ui/components/databases/tables/table-window')
      >();
    return {
      useTableWindow(records: LocalRecordNode[]) {
        loaded.ids = records.map((record) => record.id);
        return actual.useTableWindow(records);
      },
    };
  }
);
const rows = () => loaded.ids;

// Reaching the end of the rows no longer reads anything: the table holds
// still until it is asked. Asking is a click, and the control is drawn both
// above and below the rows, so take the first one.
async function readMore() {
  const button = await waitFor(() => {
    const [enabled] = screen
      .queryAllByRole('button', { name: 'Load more' })
      .filter((item) => !(item as HTMLButtonElement).disabled);
    expect(enabled).toBeDefined();
    return enabled!;
  });
  await act(async () => button.click());
}

const canReadMore = () =>
  screen
    .queryAllByRole('button', { name: 'Load more' })
    .some((item) => !(item as HTMLButtonElement).disabled);

it('continues through empty filtered pages, then stops and waits to be asked', async () => {
  fixture.matches.add('record-250');
  loadRows();
  render(<TableViewBody />);
  expect(fixture.sizes.at(-1)).toBe(100);
  expect(fixture.tailSizes).toEqual([]);
  expect(rows()).toEqual([]);
  expect(screen.queryByText('No records')).not.toBeInTheDocument();
  await readMore();
  expect(fixture.sizes.at(-1)).toBe(200);
  expect(rows()).toEqual([]);
  // Still visible, but the newly observed sentinel gives an initial event.
  await readMore();
  expect(fixture.sizes.at(-1)).toBe(300);
  expect(fixture.tailSizes).toEqual([]);
  await waitFor(() => expect(rows()).toEqual(['record-250']));
  await readMore();
  expect(fixture.sizes.at(-1)).toBe(350);
  expect(fixture.tailSizes.at(-1)).toBe(50);
  await waitFor(() => expect(rows()).toEqual(['record-250', 'tail-record']));
  expect(canReadMore()).toBe(false);
});

it('shows only the first saved-order page until scrolling and preserves order across pages', async () => {
  fixture.matches = new Set(fixture.order);
  loadRows();
  render(<TableViewBody />);
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 100)));
  await readMore();
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 200)));
  await waitFor(() =>
    expect(screen.getAllByTestId('record').length).toBeLessThan(100)
  );
  await readMore();
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 300)));
  await readMore();
  await waitFor(() =>
    expect(rows()).toEqual([...fixture.order, 'tail-record'])
  );
});

it('waits for an in-flight prefix query before observing the next page', async () => {
  fixture.matches.add('record-250');
  fixture.ready = false;
  fixture.blockAfter = 200;
  loadRows();
  const rendered = render(<TableViewBody />);
  await readMore();
  expect(fixture.sizes.at(-1)).toBe(200);
  expect(canReadMore()).toBe(false);
  expect(screen.getByText('Loading records…')).toBeVisible();
  fixture.ready = true;
  rendered.rerender(<TableViewBody />);
  await readMore();
  await waitFor(() => expect(rows()).toEqual(['record-250']));
});

it('reads the number of rows it was told to, and resets when local or view settings change', async () => {
  fixture.defaultRows = undefined;
  fixture.matches = new Set(fixture.order);
  loadRows();
  const rendered = render(<TableViewBody />);
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 25)));
  await readMore();
  // Every page is the size that was asked for, this one included.
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 50)));
  fixture.defaultRows = 100;
  rendered.rerender(<TableViewBody />);
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 100)));
  fixture.viewRows = 25;
  rendered.rerender(<TableViewBody />);
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 25)));
  expect(fixture.sizes.at(-1)).toBe(25);
});

it('keeps the unranked tail reachable when saved order ends exactly at the page boundary', async () => {
  fixture.defaultRows = undefined;
  fixture.order = fixture.order.slice(0, 25);
  fixture.matches = new Set(fixture.order);
  loadRows();
  render(<TableViewBody />);
  await waitFor(() => expect(rows()).toEqual(fixture.order));
  await readMore();
  await waitFor(() =>
    expect(rows()).toEqual([...fixture.order, 'tail-record'])
  );
  await waitFor(() => expect(canReadMore()).toBe(false));
});

it('fills only the remaining first-page slots with unranked rows', async () => {
  fixture.defaultRows = undefined;
  fixture.order = fixture.order.slice(0, 3);
  fixture.matches = new Set(fixture.order);
  fixture.tail = Array.from(
    { length: 35 },
    (_, i) => 'tail-' + String(i).padStart(2, '0')
  );
  loadRows();
  render(<TableViewBody />);
  await waitFor(() =>
    expect(rows()).toEqual([...fixture.order, ...fixture.tail.slice(0, 22)])
  );
  await readMore();
  await waitFor(() =>
    expect(rows()).toEqual([...fixture.order, ...fixture.tail])
  );
});

it('reaches the last row in one go when the reader asks to read to the end', async () => {
  fixture.defaultRows = undefined;
  fixture.matches = new Set(fixture.order);
  loadRows();
  render(<TableViewBody />);
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 25)));
  const [readAll] = screen.getAllByRole('button', { name: /Read to the end/ });
  await act(async () => readAll!.click());
  await waitFor(
    () => expect(rows()).toEqual([...fixture.order, 'tail-record']),
    { timeout: 5000 }
  );
  expect(
    Math.max(
      ...fixture.sizes.map((n, index) =>
        index ? n - fixture.sizes[index - 1]! : n
      )
    )
  ).toBeLessThanOrEqual(25);
});

it('says how far it has looked, so a page that adds no rows is not silence', async () => {
  fixture.defaultRows = undefined;
  fixture.matches.add('record-250');
  loadRows();
  render(<TableViewBody />);
  await waitFor(() =>
    expect(
      screen.getAllByText(/looked through 25 of 350 in the saved order/)[0]
    ).toBeVisible()
  );
  expect(rows()).toEqual([]);
});

it('says where the table ends instead of leaving the reader guessing', async () => {
  fixture.defaultRows = undefined;
  fixture.matches = new Set(fixture.order);
  fixture.order = fixture.order.slice(0, 10);
  fixture.tail = [];
  loadRows();
  render(<TableViewBody />);
  await waitFor(() => expect(rows()).toEqual(fixture.order));
  await waitFor(() =>
    expect(screen.getAllByText(/End of table · 10 rows/)[0]).toBeVisible()
  );
  expect(
    screen.queryAllByRole('button', { name: /Read to the end/ })
  ).toHaveLength(0);
});

it('reads nothing more until it is asked, however far the reader scrolls', async () => {
  fixture.order = Array.from({ length: 1000 }, (_, index) => 'record-' + index);
  fixture.matches = new Set(fixture.order);
  fixture.defaultRows = undefined;
  loadRows();
  render(<TableViewBody />);
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 25)));
  const requests = fixture.sizes.length;
  // Whatever happens on screen, a table left alone asks for nothing more.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(fixture.sizes.length).toBe(requests);
  expect(rows()).toEqual(fixture.order.slice(0, 25));
  expect(canReadMore()).toBe(true);
  await readMore();
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 50)));
});

it('keeps the controls out of the frame the table scrolls in, and above the rows', async () => {
  fixture.order = Array.from({ length: 1000 }, (_, index) => 'record-' + index);
  fixture.matches = new Set(fixture.order);
  fixture.defaultRows = undefined;
  loadRows();
  const { container } = render(<TableViewBody />);
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 25)));

  const frame = container.querySelector('.overflow-auto');
  expect(frame).not.toBeNull();
  const buttons = screen.getAllByRole('button', { name: 'Load more' });
  // Inside the frame, a wide table carries the controls off to the side.
  for (const button of buttons) expect(frame!.contains(button)).toBe(false);
  // Rows are added above whatever follows them, so a control placed only
  // under the table is pushed away as fast as the reader approaches it.
  expect(
    buttons[0]!.compareDocumentPosition(frame!) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
});

it('stops a read-to-end while waiting for a page, and can start again', async () => {
  fixture.defaultRows = undefined;
  fixture.matches = new Set(fixture.order);
  fixture.ready = false;
  fixture.blockAfter = 50;
  loadRows();
  const rendered = render(<TableViewBody />);
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 25)));
  const [start] = screen.getAllByRole('button', { name: /Read to the end/ });
  await act(async () => start!.click());
  await waitFor(() => expect(fixture.sizes.at(-1)).toBe(50));
  const [stop] = screen.getAllByRole('button', { name: 'Stop reading' });
  await act(async () => stop!.click());
  fixture.ready = true;
  rendered.rerender(<TableViewBody />);
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 50)));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(fixture.sizes.at(-1)).toBe(50);
  const [resume] = screen.getAllByRole('button', { name: /Read to the end/ });
  await act(async () => resume!.click());
  await waitFor(
    () => expect(rows()).toEqual([...fixture.order, 'tail-record']),
    { timeout: 5000 }
  );
});

it('reads an ordinary sorted table to its actual end', async () => {
  fixture.manualSort = false;
  fixture.defaultRows = undefined;
  fixture.order = fixture.order.slice(0, 73);
  fixture.matches = new Set(fixture.order);
  fixture.tail = [];
  loadRows();
  render(<TableViewBody />);
  await waitFor(() => expect(rows()).toHaveLength(25));
  const [start] = screen.getAllByRole('button', { name: 'Read to the end' });
  await act(async () => start!.click());
  await waitFor(() => expect(rows()).toHaveLength(73), { timeout: 5000 });
  expect(new Set(rows()).size).toBe(73);
  await waitFor(() =>
    expect(screen.getByText('End of table · 73 rows')).toBeVisible()
  );
});

it('lets the columns set the width, instead of squeezing them into the page', async () => {
  fixture.order = Array.from({ length: 100 }, (_, index) => 'record-' + index);
  fixture.matches = new Set(fixture.order);
  fixture.defaultRows = undefined;
  loadRows();
  const { container } = render(<TableViewBody />);
  await waitFor(() => expect(rows().length).toBeGreaterThan(0));

  const frame = container.querySelector('.overflow-auto');
  expect(frame).not.toBeNull();
  // A cell carries a width of its own, but as a flex item it gives that width
  // up the moment the row is told to fit the page: every column collapses to a
  // hairline. The rows sit in a box as wide as the columns, and the frame
  // scrolls across it.
  const inner = frame!.firstElementChild as HTMLElement;
  expect(inner.className).toContain('w-max');
  expect(inner.className).toContain('min-w-full');
  // The rows live in that box, not beside it.
  expect(inner.textContent).toContain('record-0');
});

it('keeps Read to the end armed through a temporary sync boundary', async () => {
  fixture.manualSort = false;
  fixture.defaultRows = 100;
  fixture.order = Array.from(
    { length: 300 },
    (_, index) => 'row-' + String(index + 1).padStart(4, '0')
  );
  fixture.matches = new Set(fixture.order);
  fixture.tail = [];
  fixture.rootCaughtUp = false;
  loadRows();
  const rendered = render(<TableViewBody />);
  await waitFor(() => expect(rows()).toHaveLength(100));
  const [start] = screen.getAllByRole('button', { name: 'Read to the end' });
  await act(async () => start!.click());
  await waitFor(() => expect(rows()).toHaveLength(300));
  expect(
    screen.queryAllByRole('button', { name: 'Stop reading' }).length
  ).toBeGreaterThan(0);
  expect(screen.queryByText(/End of table/)).not.toBeInTheDocument();
  const later = Array.from(
    { length: 702 },
    (_, index) => 'row-' + String(index + 301).padStart(4, '0')
  );
  const nodes = fixture.nodes as Collection<LocalRecordNode, string>;
  await act(async () =>
    nodes.insert(
      later.map(
        (id) =>
          ({
            id,
            type: 'record',
            databaseId: 'db',
            name: 'match',
            fields: {},
          }) as LocalRecordNode
      )
    )
  );
  await waitFor(() => expect(rows()).toEqual([...fixture.order, ...later]), {
    timeout: 5000,
  });
  fixture.rootCaughtUp = true;
  rendered.rerender(<TableViewBody />);
  await waitFor(() =>
    expect(
      screen.getAllByText(/End of table · 1002 rows/).length
    ).toBeGreaterThan(0)
  );
  await waitFor(() =>
    expect(
      screen.queryAllByRole('button', { name: 'Stop reading' })
    ).toHaveLength(0)
  );
});
