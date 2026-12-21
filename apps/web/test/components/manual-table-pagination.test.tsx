import {
  BasicIndex,
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { LocalRecordNode } from '@colanode/client/types';
import { beforeEach, expect, it, vi } from 'vitest';

import { TableViewBody } from '@colanode/ui/components/databases/tables/table-view-body';

const fixture = vi.hoisted(() => ({
  order: Array.from({ length: 350 }, (_, index) => 'record-' + index),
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
  blockAfter: 0,
  tail: ['tail-record'],
}));

vi.mock('@colanode/client/lib', () => ({
  orderRecordIds: (ids: string[], order: string[]) =>
    order.filter((id) => ids.includes(id)),
}));
vi.mock('@colanode/ui/contexts/database-view', () => ({
  useDatabaseView: () => ({
    id: 'view',
    rowsPerPage: fixture.viewRows,
    manualSort: true,
    manualRowOrder: fixture.order,
    filters: fixture.filters,
    sorts: fixture.sorts,
  }),
}));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [fixture.defaultRows, vi.fn()],
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'user',
    collections: { nodes: fixture.nodes },
  }),
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({ id: 'db', canEdit: false, fields: fixture.fields }),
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
  fixture.defaultRows = 100;
  fixture.viewRows = undefined;
  fixture.matches = new Set();
  fixture.sizes = [];
  fixture.tailSizes = [];
  fixture.ready = true;
  fixture.blockAfter = 0;
  fixture.tail = ['tail-record'];
  observations.clear();
  vi.stubGlobal('IntersectionObserver', Observer);
});

const rows = () =>
  screen.queryAllByTestId('record').map((row) => row.textContent);

async function enterViewport(repeat = false) {
  await waitFor(() => expect(observations.size).toBe(1));
  const [target, { callback, observer }] = [...observations.entries()][0]!;
  await act(async () => {
    const entry = {
      target,
      isIntersecting: true,
      intersectionRatio: 1,
    } as IntersectionObserverEntry;
    callback([entry], observer);
    if (repeat) callback([entry], observer);
  });
}

it('continues through empty filtered pages, then stops and waits to be asked', async () => {
  fixture.matches.add('record-250');
  loadRows();
  render(<TableViewBody />);
  expect(fixture.sizes.at(-1)).toBe(100);
  expect(fixture.tailSizes).toEqual([]);
  expect(rows()).toEqual([]);
  expect(screen.queryByText('No records')).not.toBeInTheDocument();
  await enterViewport(true);
  expect(fixture.sizes.at(-1)).toBe(200);
  expect(rows()).toEqual([]);
  // Still visible, but the newly observed sentinel gives an initial event.
  await enterViewport();
  expect(fixture.sizes.at(-1)).toBe(300);
  expect(fixture.tailSizes).toEqual([]);
  await waitFor(() => expect(rows()).toEqual(['record-250']));
  // A table that keeps reading while the reader scrolls never arrives. It
  // stops on its own and says so, and the reader decides whether to go on.
  await waitFor(() => expect(observations.size).toBe(0));
  await act(async () =>
    screen.getByRole('button', { name: 'Load more' }).click()
  );
  expect(fixture.sizes.at(-1)).toBe(350);
  expect(fixture.tailSizes.at(-1)).toBe(50);
  await waitFor(() => expect(rows()).toEqual(['record-250', 'tail-record']));
  expect(observations.size).toBe(0);
});

it('shows only the first saved-order page until scrolling and preserves order across pages', async () => {
  fixture.matches = new Set(fixture.order);
  loadRows();
  render(<TableViewBody />);
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 100)));
  await enterViewport();
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 200)));
  await enterViewport();
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 300)));
  await enterViewport();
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
  await enterViewport();
  expect(fixture.sizes.at(-1)).toBe(200);
  expect(observations.size).toBe(0);
  expect(screen.getByText('Loading records…')).toBeVisible();
  fixture.ready = true;
  rendered.rerender(<TableViewBody />);
  await enterViewport();
  await waitFor(() => expect(rows()).toEqual(['record-250']));
});

it('reads 25 rows first, then a wider page, and resets when local or view settings change', async () => {
  fixture.defaultRows = undefined;
  fixture.matches = new Set(fixture.order);
  loadRows();
  const rendered = render(<TableViewBody />);
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 25)));
  await enterViewport();
  // The first page is paid by every table on the page at once; this one is
  // not, so asking again reads a wider page than the setting.
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 125)));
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
  await enterViewport();
  await waitFor(() =>
    expect(rows()).toEqual([...fixture.order, 'tail-record'])
  );
  await waitFor(() => expect(observations.size).toBe(0));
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
  await enterViewport();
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
  const readAll = screen.getByRole('button', { name: /Read to the end/ });
  await act(async () => readAll.click());
  await waitFor(() =>
    expect(rows()).toEqual([...fixture.order, 'tail-record'])
  );
});

it('says how far it has looked, so a page that adds no rows is not silence', async () => {
  fixture.defaultRows = undefined;
  fixture.matches.add('record-250');
  loadRows();
  render(<TableViewBody />);
  await waitFor(() =>
    expect(
      screen.getByText(/looked through 25 of 350 in the saved order/)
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
    expect(screen.getByText(/End of table · 10 rows/)).toBeVisible()
  );
  expect(screen.queryByRole('button', { name: /Read to the end/ })).toBeNull();
});

it('stops reading on its own once the reader has had a few pages', async () => {
  fixture.order = Array.from({ length: 1000 }, (_, index) => 'record-' + index);
  fixture.matches = new Set(fixture.order);
  loadRows();
  render(<TableViewBody />);
  await waitFor(() => expect(rows()).toEqual(fixture.order.slice(0, 100)));
  for (let page = 0; page < 3; page++) await enterViewport();
  // Three pages in, the table stops asking and hands the choice over.
  await waitFor(() => expect(observations.size).toBe(0));
  expect(screen.getByRole('button', { name: 'Load more' })).toBeVisible();
  expect(screen.getByRole('button', { name: /Read to the end/ })).toBeVisible();
  const loaded = rows().length;
  await act(async () =>
    screen.getByRole('button', { name: 'Load more' }).click()
  );
  await waitFor(() => expect(rows().length).toBeGreaterThan(loaded));
});
