import { act, renderHook, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import type {
  DatabaseViewFilterAttributes,
  DatabaseViewSortAttributes,
} from '@colanode/core';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { useRecordsQuery } from '@colanode/ui/hooks/use-records-query';

vi.mock('@colanode/ui/lib/nodes', () => ({ applyNodeTransaction: vi.fn() }));
const preferences = vi.hoisted(() => ({ rows: 100 as number | undefined }));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [preferences.rows, vi.fn()],
}));
beforeEach(() => {
  preferences.rows = 100;
});

type BackendFilter = { field: string[]; operator: string; value: unknown };
type BackendQuery = {
  filters: BackendFilter[];
  limit?: number;
  sorts?: { field: string[]; direction: string }[];
};
const readField = (row: unknown, keys: string[]): unknown =>
  keys.reduce<unknown>(
    (value, key) =>
      value !== null && typeof value === 'object'
        ? (value as Record<string, unknown>)[key]
        : undefined,
    row
  );
const filters = [
  { type: 'field', fieldId: 'kind', operator: 'is_in', value: ['todo'] },
  { type: 'field', fieldId: 'done', operator: 'is_false' },
] as DatabaseViewFilterAttributes[];
const sorts: [] = [];
const record = (id: string, done?: boolean, databaseId = 'db'): LocalNode =>
  ({
    id,
    type: 'record',
    databaseId,
    name: id,
    fields: {
      kind: { type: 'string', value: 'todo' },
      ...(done === undefined ? {} : { done: { type: 'boolean', value: done } }),
    },
    createdAt: '2026-01-01',
    createdBy: 'agent',
    rootId: 'space',
    parentId: databaseId,
    localRevision: '1',
    serverRevision: '1',
  }) as LocalNode;

const mount = (
  rows: LocalNode[],
  deferred = false,
  ids?: { mode: 'include' | 'exclude'; values: readonly string[] },
  initialFilters = filters,
  currentSorts: DatabaseViewSortAttributes[] = sorts
) => {
  let publish: ((event: unknown) => void) | undefined;
  let release!: () => void;
  const gate = deferred
    ? new Promise<void>((resolve) => {
        release = resolve;
      })
    : Promise.resolve();
  const executeQuery = vi.fn(async (query: BackendQuery) => {
    const isRecords = query.filters.some(
      (filter: BackendFilter) => filter.field[0] === 'databaseId'
    );
    if (!isRecords) return [];
    await gate;
    const result = rows.filter((row) =>
      query.filters.every((filter: BackendFilter) => {
        const value = readField(row, filter.field);
        if (filter.operator === 'eq') return value === filter.value;
        if (filter.operator === 'in' || filter.operator === 'inArray')
          return Array.isArray(filter.value) && filter.value.includes(value);
        if (filter.operator === 'not_in' || filter.operator === 'not_inArray')
          return !(Array.isArray(filter.value) && filter.value.includes(value));
        throw new Error(`Unexpected test backend filter: ${filter.operator}`);
      })
    );
    if (query.sorts?.length)
      result.sort((a, b) => {
        for (const sort of query.sorts!) {
          const left = String(readField(a, sort.field));
          const right = String(readField(b, sort.field));
          if (left !== right)
            return (
              (left < right ? -1 : 1) * (sort.direction === 'desc' ? -1 : 1)
            );
        }
        return 0;
      });
    return query.limit ? result.slice(0, query.limit) : result;
  });
  Object.assign(window, {
    colanode: { executeQuery },
    eventBus: {
      subscribe: (callback: (event: unknown) => void) => {
        publish = callback;
        return 'test';
      },
      unsubscribe: vi.fn(),
    },
  });
  const nodes = createNodesCollection('agent');
  const workspace = {
    workspaceId: 'workspace',
    accountId: 'account',
    userId: 'agent',
    role: 'admin',
    collections: { nodes },
  } as ComponentProps<typeof WorkspaceContext.Provider>['value'];
  const database = {
    id: 'db',
    name: 'Test',
    fields: [
      { id: 'kind', type: 'select' },
      { id: 'done', type: 'boolean' },
    ],
  } as ComponentProps<typeof DatabaseContext.Provider>['value'];
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <WorkspaceContext.Provider value={workspace}>
      <DatabaseContext.Provider value={database}>
        {children}
      </DatabaseContext.Provider>
    </WorkspaceContext.Provider>
  );
  const count = ids?.mode === 'include' ? ids.values.length + 1 : undefined;
  const hook = renderHook(
    ({ currentFilters }) =>
      useRecordsQuery(currentFilters, currentSorts, count, ids),
    { wrapper, initialProps: { currentFilters: initialFilters } }
  );
  return {
    ...hook,
    executeQuery,
    release,
    arrive: (incoming: LocalNode[]) => {
      rows.push(...incoming);
      for (const node of incoming)
        publish?.({
          type: 'node.created',
          node,
          workspace: { userId: 'agent' },
        });
    },
  };
};

it('loads the pending view cold and after All → pending without changing data or filters', async () => {
  const hook = mount([
    record('false', false),
    record('unset'),
    record('done', true),
    record('other-db', false, 'other'),
  ]);
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual([
      'false',
      'unset',
    ])
  );
  expect(hook.result.current.isReady).toBe(true);
  hook.rerender({ currentFilters: [] });
  await waitFor(() => expect(hook.result.current.data).toHaveLength(3));
  hook.rerender({ currentFilters: filters });
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual([
      'false',
      'unset',
    ])
  );
});

it('keeps all rows when an OR group contains an unsupported branch', async () => {
  const hook = mount(
    [record('false', false), record('true', true)],
    false,
    undefined,
    [
      {
        id: 'group',
        type: 'group',
        operator: 'or',
        filters: [
          {
            id: 'supported',
            type: 'field',
            fieldId: 'done',
            operator: 'is_true',
            value: null,
          },
          {
            id: 'missing',
            type: 'field',
            fieldId: 'missing',
            operator: 'is_in',
            value: ['unknown'],
          },
        ],
      },
    ]
  );
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual([
      'false',
      'true',
    ])
  );
});

it('does not truncate a complex filter before evaluating it locally', async () => {
  const rows = Array.from({ length: 130 }, (_, index) =>
    record(`done-${index}`, true)
  );
  rows.push(record('late-pending', false));
  const hook = mount(rows);
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual([
      'late-pending',
    ])
  );
  const request = hook.executeQuery.mock.calls
    .map(([query]) => query)
    .find((query) =>
      query.filters.some(
        (filter: BackendFilter) => filter.field[0] === 'databaseId'
      )
    );
  expect(request?.limit).toBeUndefined();
  expect(request?.filters).toContainEqual({
    field: ['databaseId'],
    operator: 'eq',
    value: 'db',
  });
});

it('keeps a pending load distinct from a ready empty result', async () => {
  const hook = mount([], true);
  await waitFor(() =>
    expect(
      hook.executeQuery.mock.calls.some(([query]) =>
        query.filters.some(
          (filter: BackendFilter) => filter.field[0] === 'databaseId'
        )
      )
    ).toBe(true)
  );
  expect(hook.result.current.isReady).toBe(false);
  expect(hook.result.current.data).toHaveLength(0);
  hook.release();
  await waitFor(() => expect(hook.result.current.isReady).toBe(true));
  expect(hook.result.current.data).toHaveLength(0);
});

it('loads saved rows beyond the first page and excludes them from the remaining pages', async () => {
  const rows = [
    record('a-ranked', false),
    ...Array.from({ length: 130 }, (_, index) =>
      record(`task-${String(index).padStart(3, '0')}`, false)
    ),
    record('z-ranked', false),
    record('z-hidden', true),
  ];
  const values = ['a-ranked', 'z-ranked', 'z-hidden'];
  const ranked = mount(rows, false, { mode: 'include', values });
  await waitFor(() =>
    expect(ranked.result.current.data.map((row) => row.id)).toEqual([
      'a-ranked',
      'z-ranked',
    ])
  );
  ranked.unmount();

  const unranked = mount(rows, false, { mode: 'exclude', values });
  await waitFor(() => expect(unranked.result.current.data).toHaveLength(100));
  await act(async () => {
    unranked.result.current.fetchNextPage();
  });
  await waitFor(() => expect(unranked.result.current.data).toHaveLength(130));
  expect(
    unranked.result.current.data.every((row) => row.id.startsWith('task-'))
  ).toBe(true);
});

it('uses 25 on a cold view with no preference and can read all rows across pages', async () => {
  preferences.rows = undefined;
  const rows = Array.from({ length: 42 }, (_, i) =>
    record('item-' + String(i).padStart(2, '0'), false)
  );
  const hook = mount(rows);
  await waitFor(() => expect(hook.result.current.data).toHaveLength(25));
  expect(hook.result.current.hasNextPage).toBe(true);
  await act(async () => {
    hook.result.current.fetchNextPage();
  });
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual(
      rows.map((row) => row.id)
    )
  );
  expect(hook.result.current.hasNextPage).toBe(false);
});

it('pushes a non-null saved ID exclusion and the page limit to a cold database query', async () => {
  preferences.rows = undefined;
  const rows = Array.from({ length: 65 }, (_, i) =>
    record('item-' + String(i).padStart(2, '0'), false)
  );
  const excluded = rows.slice(0, 10).map((row) => row.id);
  const hook = mount(rows, false, { mode: 'exclude', values: excluded }, []);
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual(
      rows.slice(10, 35).map((row) => row.id)
    )
  );
  const request = hook.executeQuery.mock.calls
    .map(([query]) => query)
    .find((query) =>
      query.filters.some(
        (filter) => filter.field[0] === 'id' && filter.operator === 'not_in'
      )
    );
  expect(request?.filters).toContainEqual({
    field: ['id'],
    operator: 'not_in',
    value: excluded,
  });
  expect(request?.limit).toBe(26);
});

it('loads the final row on a 10-row cold view instead of mistaking a repeated prefix for the last page', async () => {
  preferences.rows = 10;
  const rows = Array.from({ length: 12 }, (_, i) =>
    record('row-' + String(i + 1).padStart(2, '0'), false)
  );
  const hook = mount(rows, false, undefined, []);
  await waitFor(() => expect(hook.result.current.data).toHaveLength(10));
  expect(hook.result.current.hasNextPage).toBe(true);
  await act(async () => {
    hook.result.current.fetchNextPage();
  });
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual(
      rows.map((row) => row.id)
    )
  );
  expect(hook.result.current.hasNextPage).toBe(false);
});

it('reads successive bounded prefixes on a cold 35-record view', async () => {
  preferences.rows = 10;
  const rows = Array.from({ length: 35 }, (_, i) =>
    record('row-' + String(i + 1).padStart(2, '0'), false)
  );
  const hook = mount(rows, false, undefined, []);
  for (const count of [10, 20, 30, 35]) {
    await waitFor(() =>
      expect(hook.result.current.data.map((row) => row.id)).toEqual(
        rows.slice(0, count).map((row) => row.id)
      )
    );
    expect(hook.result.current.hasNextPage).toBe(count < rows.length);
    if (count < rows.length) {
      await act(async () => {
        hook.result.current.fetchNextPage();
      });
    }
  }
  const limits = hook.executeQuery.mock.calls
    .map(([query]) => query)
    .filter((query) =>
      query.filters.some((filter) => filter.field[0] === 'databaseId')
    )
    .map((query) => query.limit);
  expect(limits).toEqual([11, 21, 31, 41]);
});

it('filters a cold view with the saved name-equality condition', async () => {
  preferences.rows = 10;
  const rows = Array.from({ length: 12 }, (_, i) =>
    record('row-' + String(i + 1).padStart(2, '0'), false)
  );
  const hook = mount(rows, false, undefined, [
    {
      type: 'field',
      id: 'name',
      fieldId: 'name',
      operator: 'is_equal_to',
      value: 'row-03',
    },
  ]);
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual(['row-03'])
  );
  expect(hook.result.current.hasNextPage).toBe(false);
});

it('rebuilds the sorted prefix as earlier names arrive during cold sync', async () => {
  preferences.rows = 10;
  const all = Array.from({ length: 1002 }, (_, i) =>
    record('row-' + String(i + 1).padStart(4, '0'), false)
  );
  const hook = mount(
    [...all.slice(0, 11), ...all.slice(600, 700)],
    false,
    undefined,
    [],
    [{ id: 'name', fieldId: 'name', direction: 'asc' }]
  );
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual(
      all.slice(0, 10).map((row) => row.id)
    )
  );
  await act(async () => hook.result.current.fetchNextPage());
  await waitFor(() => expect(hook.result.current.data).toHaveLength(20));
  await act(async () => hook.arrive(all.slice(11, 600)));
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual(
      all.slice(0, 20).map((row) => row.id)
    )
  );
  await act(async () => hook.arrive(all.slice(700)));
  await act(async () => hook.result.current.fetchNextPage());
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual(
      all.slice(0, 30).map((row) => row.id)
    )
  );
  expect(hook.result.current.hasNextPage).toBe(true);
});
