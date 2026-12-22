import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { expect, it, vi } from 'vitest';

import type { RankedRecordsQueryInput } from '@colanode/client/queries';
import type { LocalRecordNode } from '@colanode/client/types';
import type {
  DatabaseViewFilterAttributes,
  DatabaseViewSortAttributes,
} from '@colanode/core';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { useRecordsQuery } from '@colanode/ui/hooks/use-records-query';

vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [10, vi.fn()],
}));

it('asks the local worker for a bounded ranked prefix and refreshes it when records arrive', async () => {
  const rows = Array.from(
    { length: 1002 },
    (_, i) =>
      ({
        id: 'row-' + String(i + 1).padStart(4, '0'),
        name: 'Row ' + String(i + 1),
        type: 'record',
        databaseId: 'db',
        fields: {},
      }) as LocalRecordNode
  );
  const nodes = createCollection(
    localOnlyCollectionOptions<LocalRecordNode>({
      getKey: (value) => value.id,
      initialData: [],
    })
  );
  let listener: ((event: unknown) => void) | undefined;
  const queries: RankedRecordsQueryInput[] = [];
  let ordered = [...rows];
  let pending: (() => void) | undefined;
  let block = false;
  const executeQuery = vi.fn(async (input: RankedRecordsQueryInput) => {
    expect(input.type).toBe('record.ranked.list');
    queries.push(input);
    if (block)
      await new Promise<void>((resolve) => {
        pending = resolve;
      });
    return ordered.slice(0, input.limit);
  });
  Object.assign(window, {
    colanode: { executeQuery },
    eventBus: {
      subscribe: (callback: (event: unknown) => void) => {
        listener = callback;
        return 'rank';
      },
      unsubscribe: vi.fn(),
    },
  });
  const workspace = {
    userId: 'u',
    collections: { nodes },
  } as ComponentProps<typeof WorkspaceContext.Provider>['value'];
  const database = {
    id: 'db',
    fields: [
      {
        id: 'status',
        type: 'select',
        name: 'Status',
        index: 'a0',
        options: { a: { id: 'a', name: 'A', index: 'a0', color: 'gray' } },
      },
    ],
  } as ComponentProps<typeof DatabaseContext.Provider>['value'];
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <WorkspaceContext.Provider value={workspace}>
      <DatabaseContext.Provider value={database}>
        {children}
      </DatabaseContext.Provider>
    </WorkspaceContext.Provider>
  );
  const sorts = [
    { id: 'sort', fieldId: 'status', direction: 'asc' },
  ] as DatabaseViewSortAttributes[];
  const initial: DatabaseViewFilterAttributes[] = [
    {
      id: 'f',
      type: 'field',
      fieldId: 'status',
      operator: 'is_in',
      value: ['a'],
    },
  ];
  const hook = renderHook(({ filters }) => useRecordsQuery(filters, sorts), {
    wrapper,
    initialProps: { filters: initial },
  });
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual(
      rows.slice(0, 10).map((row) => row.id)
    )
  );
  expect(queries.map((query) => query.limit)).toEqual([11]);
  expect(queries[0]!.predicate).toMatchObject({ type: 'func', name: 'eq' });
  block = true;
  await act(async () => hook.result.current.fetchNextPage());
  await waitFor(() =>
    expect(queries.map((query) => query.limit)).toEqual([11, 21])
  );
  expect(hook.result.current.data).toHaveLength(10);
  expect(hook.result.current.isFetchingNextPage).toBe(true);
  block = false;
  await act(async () => pending?.());
  await waitFor(() => expect(hook.result.current.data).toHaveLength(20));
  ordered = [rows[1001]!, ...rows.slice(0, 1001)];
  await act(async () => {
    for (let i = 0; i < 100; i++)
      listener?.({
        type: 'node.updated',
        workspace: { userId: 'u' },
        node: rows[i],
      });
  });
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual(
      ordered.slice(0, 20).map((row) => row.id)
    )
  );
  expect(queries.map((query) => query.limit)).toEqual([11, 21, 21]);
  hook.rerender({
    filters: [
      {
        id: 'group',
        type: 'group',
        operator: 'or',
        filters: [
          {
            id: 'supported',
            type: 'field',
            fieldId: 'status',
            operator: 'is_in',
            value: ['a'],
          },
          {
            id: 'missing',
            type: 'field',
            fieldId: 'missing',
            operator: 'is_in',
            value: ['b'],
          },
        ],
      },
    ],
  });
  await waitFor(() =>
    expect(queries.at(-1)!.predicate).toMatchObject({
      type: 'func',
      name: 'eq',
      args: [
        { type: 'val', value: 1 },
        { type: 'val', value: 1 },
      ],
    })
  );
});

it('sorts authorized shared records without querying the private workspace store', async () => {
  const fields = [
    {
      id: 'status',
      type: 'select',
      name: 'Status',
      index: 'a0',
      options: {
        z: { id: 'z', name: 'First', index: 'a0', color: 'gray' },
        a: { id: 'a', name: 'Second', index: 'a1', color: 'gray' },
      },
    },
  ];
  const nodes = createCollection(
    localOnlyCollectionOptions<LocalRecordNode>({
      getKey: (row) => row.id,
      initialData: ['a', 'z', 'unknown'].map(
        (option, i) =>
          ({
            id: 'row' + i,
            type: 'record',
            databaseId: 'db',
            name: 'Row ' + i,
            fields: { status: { type: 'string', value: option } },
          }) as LocalRecordNode
      ),
    })
  );
  const executeQuery = vi.fn();
  Object.assign(window, {
    colanode: { executeQuery },
    eventBus: { subscribe: vi.fn(), unsubscribe: vi.fn() },
  });
  const workspace = {
    userId: 'guest',
    collections: { nodes },
  } as ComponentProps<typeof WorkspaceContext.Provider>['value'];
  const database = { id: 'db', shared: true, fields } as ComponentProps<
    typeof DatabaseContext.Provider
  >['value'];
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <WorkspaceContext.Provider value={workspace}>
      <DatabaseContext.Provider value={database}>
        {children}
      </DatabaseContext.Provider>
    </WorkspaceContext.Provider>
  );
  const hook = renderHook(
    () =>
      useRecordsQuery([], [{ id: 's', fieldId: 'status', direction: 'asc' }]),
    { wrapper }
  );
  await waitFor(() =>
    expect(hook.result.current.data.map((row) => row.id)).toEqual([
      'row1',
      'row0',
      'row2',
    ])
  );
  expect(executeQuery).not.toHaveBeenCalled();
});
