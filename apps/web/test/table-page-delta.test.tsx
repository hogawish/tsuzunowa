import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { act, renderHook, waitFor } from '@testing-library/react';
import { it, expect, vi } from 'vitest';

import type { LocalRecordNode } from '@colanode/client/types';
import { useTablePages } from '@colanode/ui/components/databases/tables/use-table-pages';

const nodes = createCollection(
  localOnlyCollectionOptions<LocalRecordNode>({
    getKey: (row) => row.id,
    initialData: [],
  })
);
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'u', collections: { nodes } }),
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({ id: 'db', fields: [] }),
}));
vi.mock('@colanode/ui/contexts/database-view', () => ({
  useDatabaseView: () => ({ filters: [], sorts: [] }),
}));

it('only loads missing values and replaces the order after a concurrent edit', async () => {
  let order = ['a', 'b', 'c', 'd', 'e'];
  const reads: string[][] = [];
  let refresh!: (event: unknown) => void;
  Object.assign(nodes.utils, {
    hold: (rows: LocalRecordNode[]) => nodes.insert(rows),
  });
  const row = (id: string) =>
    ({
      id,
      databaseId: 'db',
      type: 'record',
      fields: {},
      name: id,
    }) as LocalRecordNode;
  nodes.insert(row('a'));
  Object.assign(window, {
    eventBus: {
      subscribe: (callback: typeof refresh) => {
        refresh = callback;
        return 'table';
      },
      unsubscribe: vi.fn(),
    },
    colanode: {
      executeQuery: async (input: {
        type: string;
        filters: { value: string[] }[];
      }) => {
        if (input.type === 'record.ranked.ids') return order;
        const ids = input.filters[0]!.value;
        reads.push(ids);
        return ids.map(row);
      },
    },
  });
  const { result, rerender } = renderHook(
    (shown: number) =>
      useTablePages(
        { data: [] } as Parameters<typeof useTablePages>[0],
        [],
        shown,
        vi.fn(),
        true
      ),
    { initialProps: 2 }
  );
  const ids = () => result.current.data.map((record) => record.id);
  await waitFor(() => expect(ids()).toEqual(['a', 'b']));
  rerender(4);
  await waitFor(() => expect(ids()).toEqual(['a', 'b', 'c', 'd']));
  order = ['e', 'a', 'c', 'b', 'd'];
  act(() =>
    refresh({
      type: 'node.updated',
      workspace: { userId: 'u' },
      node: row('e'),
    })
  );
  await waitFor(() => expect(ids()).toEqual(['e', 'a', 'c', 'b']));
  rerender(5);
  await waitFor(() => expect(ids()).toEqual(order));
  expect(reads).toEqual([['b'], ['c', 'd'], ['e']]);
});
