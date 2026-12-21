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
    manualSort: true,
    manualRowOrder: fixture.order,
    filters: fixture.filters,
    sorts: fixture.sorts,
  }),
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
      if (ids?.mode === 'include') {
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
  fixture.matches = new Set();
  fixture.sizes = [];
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

it('continues through empty filtered pages until matching rows and the unranked tail are reached', async () => {
  fixture.matches.add('record-250');
  loadRows();
  render(<TableViewBody />);
  expect(fixture.sizes.at(-1)).toBe(100);
  expect(rows()).toEqual([]);
  expect(screen.queryByText('No records')).not.toBeInTheDocument();
  await enterViewport(true);
  expect(fixture.sizes.at(-1)).toBe(200);
  expect(rows()).toEqual([]);
  // Still visible, but the newly observed sentinel gives an initial event.
  await enterViewport();
  expect(fixture.sizes.at(-1)).toBe(300);
  await waitFor(() => expect(rows()).toEqual(['record-250']));
  await enterViewport();
  expect(fixture.sizes.at(-1)).toBe(350);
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
