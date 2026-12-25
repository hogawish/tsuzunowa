import { act, renderHook, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import type { DatabaseViewFilterAttributes } from '@colanode/core';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { DatabaseViewContext } from '@colanode/ui/contexts/database-view';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { useViewRecordsQuery } from '@colanode/ui/hooks/use-view-records-query';

type ViewContext = ComponentProps<typeof DatabaseViewContext.Provider>['value'];

vi.mock('@colanode/ui/lib/nodes', () => ({ applyNodeTransaction: vi.fn() }));
vi.mock('@colanode/ui/hooks/use-rows-per-page', () => ({
  useRowsPerPage: () => 2,
}));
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
  view: Partial<ViewContext>,
  filters: DatabaseViewFilterAttributes[] = []
) => {
  const executeQuery = vi.fn(async (query: BackendQuery) => {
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
          return !(Array.isArray(filter.value) && filter.value.includes(value));
        throw new Error(`Unexpected test backend filter: ${filter.operator}`);
      })
    );
    return query.limit ? result.slice(0, query.limit) : result;
  });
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
          value={{ id: 'view', filters, sorts: [], ...view } as ViewContext}
        >
          {children}
        </DatabaseViewContext.Provider>
      </DatabaseContext.Provider>
    </WorkspaceContext.Provider>
  );
  const hook = renderHook(() => useViewRecordsQuery(filters), { wrapper });
  return { ...hook, executeQuery };
};

const shown = (hook: ReturnType<typeof mount>) =>
  hook.result.current.data.map((row) => row.id);

it('shows the rows of any layout in the saved order', async () => {
  const rows = ['a', 'b', 'c', 'd'].map((id) => record(id));
  const hook = mount(rows, {
    manualSort: true,
    manualRowOrder: ['d', 'b', 'a', 'c'],
  });
  await waitFor(() => expect(shown(hook)).toEqual(['d', 'b']));
  expect(hook.result.current.hasNextPage).toBe(true);
  act(() => hook.result.current.fetchNextPage());
  await waitFor(() => expect(shown(hook)).toEqual(['d', 'b', 'a', 'c']));
});

it('reads past saved rows the filter hides until a page is full', async () => {
  const hidden = ['h1', 'h2', 'h3', 'h4', 'h5'];
  const hook = mount(
    [...hidden.map((id) => record(id, true)), record('z'), record('y')],
    { manualSort: true, manualRowOrder: [...hidden, 'z', 'y'] },
    hideDone
  );
  // Never a page that is ready and empty while rows are still to come.
  await waitFor(() => {
    expect(hook.result.current.isReady).toBe(true);
    expect(shown(hook)).toEqual(['z', 'y']);
  });
});

it('ignores a saved order that is not in use', async () => {
  const hook = mount([record('a'), record('b')], {
    manualSort: false,
    manualRowOrder: ['b', 'a'],
  });
  await waitFor(() => expect(shown(hook)).toEqual(['a', 'b']));
});
