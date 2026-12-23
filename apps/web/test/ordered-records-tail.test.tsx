import { act, renderHook, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import type { DatabaseViewFilterAttributes } from '@colanode/core';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { DatabaseViewContext } from '@colanode/ui/contexts/database-view';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { useOrderedRecordsQuery } from '@colanode/ui/hooks/use-ordered-records-query';

vi.mock('@colanode/ui/lib/nodes', () => ({ applyNodeTransaction: vi.fn() }));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));

type BackendFilter = { field: string[]; operator: string; value: unknown };
type BackendQuery = { filters: BackendFilter[]; limit?: number };

const readField = (row: unknown, keys: string[]): unknown =>
  keys.reduce<unknown>(
    (value, key) =>
      value !== null && typeof value === 'object'
        ? (value as Record<string, unknown>)[key]
        : undefined,
    row
  );

const record = (id: string, done = false): LocalNode =>
  ({
    id,
    type: 'record',
    databaseId: 'db',
    name: id,
    fields: { done: { type: 'boolean', value: done } },
    createdAt: '2026-01-01',
    createdBy: 'agent',
    rootId: 'space',
    parentId: 'db',
    localRevision: '1',
    serverRevision: '1',
  }) as LocalNode;

const hideDone = [
  {
    id: 'f',
    type: 'field',
    fieldId: 'done',
    operator: 'is_false',
    value: null,
  },
] as DatabaseViewFilterAttributes[];

const mount = (
  rows: LocalNode[],
  order: readonly string[],
  shown: number,
  filters: DatabaseViewFilterAttributes[] = [],
  keyword?: string
) => {
  const ranked = vi.fn(async (_limit: number): Promise<LocalNode[]> => []);
  const executeQuery = vi.fn(
    async (query: BackendQuery & { type?: string }) => {
      if (query.type === 'record.ranked.list') return ranked(query.limit!);
      const isRecords = query.filters.some(
        (filter) => filter.field[0] === 'databaseId'
      );
      if (!isRecords) return [];
      const result = rows.filter((row) =>
        query.filters.every((filter) => {
          const value = readField(row, filter.field);
          if (filter.operator === 'eq') return value === filter.value;
          if (filter.operator === 'in')
            return Array.isArray(filter.value) && filter.value.includes(value);
          if (filter.operator === 'not_in')
            return !(
              Array.isArray(filter.value) && filter.value.includes(value)
            );
          throw new Error(`Unexpected test backend filter: ${filter.operator}`);
        })
      );
      return query.limit ? result.slice(0, query.limit) : result;
    }
  );
  Object.assign(window, {
    colanode: { executeQuery },
    eventBus: { subscribe: () => 'test', unsubscribe: vi.fn() },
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
    fields: [{ id: 'done', type: 'boolean' }],
  } as ComponentProps<typeof DatabaseContext.Provider>['value'];
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <WorkspaceContext.Provider value={workspace}>
      <DatabaseContext.Provider value={database}>
        <DatabaseViewContext.Provider
          value={
            { keyword } as ComponentProps<
              typeof DatabaseViewContext.Provider
            >['value']
          }
        >
          {children}
        </DatabaseViewContext.Provider>
      </DatabaseContext.Provider>
    </WorkspaceContext.Provider>
  );
  const hook = renderHook(
    (count: number) =>
      useOrderedRecordsQuery(filters, [], order, count, () => {}),
    { wrapper, initialProps: shown }
  );
  return { ...hook, executeQuery, ranked };
};

const idFilters = (executeQuery: ReturnType<typeof vi.fn>) =>
  executeQuery.mock.calls
    .map(([query]) => query as BackendQuery)
    .flatMap((query) => query.filters)
    .filter((filter) => filter.field[0] === 'id');

it('reads no empty tail while the saved order still has entries left', async () => {
  const hook = mount(
    [record('a'), record('b'), record('c'), record('d')],
    ['a', 'b', 'c', 'd'],
    2
  );
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual(['a', 'b'])
  );
  expect(hook.result.current.isReady).toBe(true);
  expect(hook.result.current.hasNextPage).toBe(true);
  expect(
    idFilters(hook.executeQuery).filter(
      (filter) => filter.operator === 'eq' && filter.value === ''
    )
  ).toHaveLength(0);
});

it('reads the rows outside the saved order once the saved order is used up', async () => {
  const hook = mount(
    [record('a'), record('b'), record('loose'), record('other')],
    ['a', 'b'],
    4
  );
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual([
      'a',
      'b',
      'loose',
      'other',
    ])
  );
  expect(hook.result.current.isReady).toBe(true);
  const excluded = idFilters(hook.executeQuery).filter(
    (filter) => filter.operator === 'not_in'
  );
  expect(excluded.length).toBeGreaterThan(0);
  expect(excluded[0]!.value).toEqual(['a', 'b']);
});

it('keeps the saved order of the rows it shows', async () => {
  const hook = mount(
    [record('a'), record('b'), record('c')],
    ['c', 'a', 'b'],
    3
  );
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual([
      'c',
      'a',
      'b',
    ])
  );
});

it('lets a filtered-out saved row take its turn without showing it', async () => {
  const hook = mount(
    [record('a'), record('hidden', true), record('c'), record('d')],
    ['a', 'hidden', 'c', 'd'],
    2,
    hideDone
  );
  await waitFor(() => expect(hook.result.current.isReady).toBe(true));
  expect(hook.result.current.data.map((row) => row.id)).toEqual(['a']);
  // 'hidden' used one of the two slots, so there is more of the saved order
  // left to look through.
  expect(hook.result.current.hasNextPage).toBe(true);
});

it('skips a saved id that is no longer a row', async () => {
  const hook = mount([record('a'), record('c')], ['a', 'gone', 'c'], 3);
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual(['a', 'c'])
  );
  expect(hook.result.current.isReady).toBe(true);
});

it('does not reuse a stale ranked tail after returning to the saved prefix', async () => {
  const hook = mount([], ['a', 'b', 'c'], 2, [], 'search');
  await waitFor(() => expect(hook.result.current.isReady).toBe(true));
  expect(hook.ranked).toHaveBeenCalledTimes(1);
  // The one-slot tail asks for a second row to detect the next page.
  hook.ranked.mockImplementation(async (limit) =>
    limit === 2 ? [record('loose')] : []
  );
  hook.rerender(4);
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual(['loose'])
  );
  hook.rerender(2);
  await waitFor(() => expect(hook.result.current.isReady).toBe(true));
  expect(hook.result.current.data).toEqual([]);
  let finish!: (rows: LocalNode[]) => void;
  const pending = new Promise<LocalNode[]>((resolve) => {
    finish = resolve;
  });
  hook.ranked.mockImplementation(async (limit) => (limit === 2 ? pending : []));
  await act(async () => hook.rerender(4));
  expect(hook.result.current.data).toEqual([]);
  expect(hook.result.current.isReady).toBe(false);
  await act(async () => finish([]));
  await waitFor(() => expect(hook.result.current.isReady).toBe(true));
  expect(hook.result.current.hasNextPage).toBe(false);
  expect(hook.result.current.data).toEqual([]);
});
