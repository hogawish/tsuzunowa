import { act, renderHook, waitFor } from '@testing-library/react';
import type { ComponentProps, ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { DatabaseAheadFetchMutationInput } from '@colanode/client/mutations';
import type { LocalNode } from '@colanode/client/types';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { DatabaseInViewContext } from '@colanode/ui/contexts/database-in-view';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { useRecordsQuery } from '@colanode/ui/hooks/use-records-query';

vi.mock('@colanode/ui/lib/nodes', () => ({ applyNodeTransaction: vi.fn() }));
const device = vi.hoisted(() => ({ caughtUp: false as boolean | undefined }));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: (namespace: string) => [
    namespace === 'sync.root' ? device.caughtUp : undefined,
    vi.fn(),
  ],
}));
beforeEach(() => {
  device.caughtUp = false;
});

const record = (index: number): LocalNode =>
  ({
    id: `row${String(index).padStart(3, '0')}`,
    type: 'record',
    databaseId: 'db',
    name: `Row ${index}`,
    fields: {},
    createdAt: '2026-01-01',
    createdBy: 'member',
    rootId: 'space',
    parentId: 'db',
    localRevision: '0',
    serverRevision: '1',
  }) as LocalNode;

type Rows = NonNullable<DatabaseAheadFetchMutationInput['rows']>;

/** A device that holds nothing, and a server that holds `total` rows. */
const mount = (
  total: number,
  options: {
    ids?: { mode: 'include' | 'exclude'; values: readonly string[] };
    inView?: boolean;
    offline?: boolean;
  } = {}
) => {
  const server = Array.from({ length: total }, (_, index) => record(index));
  const local: LocalNode[] = [];
  let publish: ((event: unknown) => void) | undefined;
  const arrive = (nodes: LocalNode[]) => {
    for (const node of nodes) {
      if (local.some((row) => row.id === node.id)) continue;
      local.push(node);
      publish?.({
        type: 'node.created',
        node,
        workspace: { userId: 'member' },
      });
    }
  };
  const asked: Rows[] = [];
  let answer!: () => void;
  const gate = new Promise<void>((resolve) => (answer = resolve));
  Object.assign(window, {
    colanode: {
      executeQuery: async (query: {
        filters: { field: string[]; operator: string; value: unknown }[];
        limit?: number;
      }) => {
        const rows = local
          .filter((row) =>
            query.filters.every(({ field, operator, value }) => {
              const own = (row as unknown as Record<string, unknown>)[
                field[0]!
              ];
              return operator === 'eq'
                ? own === value
                : (value as unknown[]).includes(own) !==
                    operator.startsWith('not');
            })
          )
          .sort((a, b) => (a.id < b.id ? -1 : 1));
        return query.limit ? rows.slice(0, query.limit) : rows;
      },
      executeMutation: async (input: DatabaseAheadFetchMutationInput) => {
        const rows = input.rows!;
        asked.push(rows);
        await gate;
        if (options.offline)
          return {
            success: true,
            output: { status: 'failed', rowCount: 0, hasMore: false },
          };
        const all = server.filter(
          (row) =>
            (!rows.include || rows.include.includes(row.id)) &&
            !rows.exclude?.includes(row.id)
        );
        const found = all.slice(rows.offset, rows.offset + rows.limit);
        arrive(found);
        return {
          success: true,
          output: {
            status: 'ready',
            rowCount: found.length,
            hasMore: all.length > rows.offset + rows.limit,
          },
        };
      },
    },
    eventBus: {
      subscribe: (callback: (event: unknown) => void) => {
        publish = callback;
        return 'test';
      },
      unsubscribe: vi.fn(),
    },
  });

  const workspace = {
    workspaceId: 'workspace',
    accountId: 'account',
    userId: 'member',
    role: 'admin',
    collections: { nodes: createNodesCollection('member') },
  } as ComponentProps<typeof WorkspaceContext.Provider>['value'];
  const database = {
    id: 'db',
    rootId: 'space',
    name: 'Test',
    fields: [],
  } as unknown as ComponentProps<typeof DatabaseContext.Provider>['value'];
  const screen = { inView: options.inView ?? true };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <WorkspaceContext.Provider value={workspace}>
      <DatabaseContext.Provider value={database}>
        <DatabaseInViewContext.Provider value={{ inView: screen.inView }}>
          {children}
        </DatabaseInViewContext.Provider>
      </DatabaseContext.Provider>
    </WorkspaceContext.Provider>
  );
  const none: [] = [];
  const count =
    options.ids?.mode === 'include' ? options.ids.values.length + 1 : 25;
  const hook = renderHook(
    () => useRecordsQuery(none, none, count, options.ids),
    { wrapper }
  );
  return {
    ...hook,
    asked,
    server,
    screen,
    arrive,
    answer: () => act(async () => answer()),
  };
};

it('fills the page on screen while the space is still being read', async () => {
  const hook = mount(60);
  await waitFor(() => expect(hook.result.current.isReady).toBe(true));
  // Nothing here yet is not the same as nothing to show.
  expect(hook.result.current).toMatchObject({ data: [], isAwaitingRows: true });

  await hook.answer();
  await waitFor(() => expect(hook.result.current.data).toHaveLength(25));
  expect(hook.result.current.data[0]!.id).toBe('row000');
  expect(hook.result.current).toMatchObject({
    isAwaitingRows: false,
    hasNextPage: true,
    isFetchingNextPage: false,
  });
  expect(hook.asked).toMatchObject([{ offset: 0, limit: 25 }]);
});

it('loads more from where the page ended, up to the last row', async () => {
  const hook = mount(40);
  await hook.answer();
  await waitFor(() => expect(hook.result.current.data).toHaveLength(25));
  act(() => hook.result.current.fetchNextPage());
  await waitFor(() => expect(hook.result.current.data).toHaveLength(40));
  await waitFor(() => expect(hook.result.current.hasNextPage).toBe(false));
  expect(hook.asked.map((rows) => rows.offset)).toEqual([0, 25]);
});

it('goes by the saved order when there is one, and asks once', async () => {
  const values = ['row030', 'row004', 'row017'];
  const hook = mount(60, { ids: { mode: 'include', values } });
  await hook.answer();
  await waitFor(() => expect(hook.result.current.data).toHaveLength(3));
  expect(hook.asked).toMatchObject([{ include: values }]);
  // The stream catching up with them changes nothing.
  act(() => hook.arrive(hook.server));
  hook.rerender();
  expect(hook.result.current.data).toHaveLength(3);
  expect(hook.asked).toHaveLength(1);
});

it('says there is nothing once the server has said so', async () => {
  const hook = mount(0);
  await waitFor(() => expect(hook.result.current.isAwaitingRows).toBe(true));
  await hook.answer();
  await waitFor(() => expect(hook.result.current.isAwaitingRows).toBe(false));
  expect(hook.result.current).toMatchObject({ data: [], hasNextPage: false });
});

it('asks for a database further down only when it comes into view', async () => {
  const hook = mount(5, { inView: false });
  await hook.answer();
  await waitFor(() => expect(hook.result.current.isReady).toBe(true));
  expect(hook.asked).toEqual([]);
  expect(hook.result.current.isAwaitingRows).toBe(true);
  hook.screen.inView = true;
  hook.rerender();
  await waitFor(() => expect(hook.result.current.data).toHaveLength(5));
});

it('leaves it to the stream when there is no answer', async () => {
  const hook = mount(5, { offline: true });
  await hook.answer();
  await waitFor(() => expect(hook.result.current.isReady).toBe(true));
  expect(hook.result.current.isAwaitingRows).toBe(true);
  act(() => hook.arrive(hook.server));
  await waitFor(() => expect(hook.result.current.data).toHaveLength(5));
  expect(hook.asked).toHaveLength(1);
});

it('asks for nothing once the space is here', async () => {
  device.caughtUp = true;
  const hook = mount(5);
  await waitFor(() => expect(hook.result.current.isReady).toBe(true));
  expect(hook.asked).toEqual([]);
  expect(hook.result.current).toMatchObject({
    data: [],
    isAwaitingRows: false,
  });
});
