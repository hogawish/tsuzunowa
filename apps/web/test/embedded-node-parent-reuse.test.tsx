import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { act, render, screen } from '@testing-library/react';
import type { ContextType } from 'react';
import { expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { NodeProvider } from '@colanode/ui/components/nodes/node-provider';
import { ServerContext } from '@colanode/ui/contexts/server';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@colanode/ui/lib/nodes', () => ({ applyNodeTransaction: vi.fn() }));
vi.mock('@colanode/ui/hooks/use-roots-syncing', () => ({
  useRootsSyncing: () => false,
}));

type BackendFilter = { field: string[]; operator: string; value: unknown };
type BackendQuery = { filters: BackendFilter[] };

const userId = 'agent';
const spaceId = 'space-1';
const pageId = 'page-1';

const space = {
  id: spaceId,
  rootId: spaceId,
  type: 'space',
  name: 'Space',
  collaborators: { [userId]: 'admin' },
  visibility: 'private',
  localRevision: '1',
  serverRevision: '1',
} as unknown as LocalNode;

const page = {
  id: pageId,
  rootId: spaceId,
  parentId: spaceId,
  type: 'page',
  name: 'Page',
  localRevision: '1',
  serverRevision: '1',
} as unknown as LocalNode;

const database = (index: number) =>
  ({
    id: `database-${index}`,
    rootId: spaceId,
    parentId: pageId,
    type: 'database',
    name: `Table ${index}`,
    fields: {},
    localRevision: '1',
    serverRevision: '1',
  }) as unknown as LocalNode;

const mount = (embeds: number) => {
  const rows = [
    space,
    page,
    ...Array.from({ length: embeds }, (_, i) => database(i)),
  ];
  const executeQuery = vi.fn(async (query: BackendQuery) =>
    rows.filter((row) =>
      query.filters.every((filter) => {
        const value = (row as unknown as Record<string, unknown>)[
          filter.field[0]!
        ];
        if (filter.operator === 'eq') return value === filter.value;
        if (filter.operator === 'in')
          return Array.isArray(filter.value) && filter.value.includes(value);
        return true;
      })
    )
  );
  Object.assign(window, {
    colanode: { executeQuery },
    eventBus: { subscribe: () => 'test', unsubscribe: vi.fn() },
  });
  const nodes = createNodesCollection(userId);
  render(
    <WorkspaceContext.Provider
      value={
        { userId, collections: { nodes } } as unknown as ContextType<
          typeof WorkspaceContext
        >
      }
    >
      <NodeProvider nodeId={pageId}>
        {Array.from({ length: embeds }, (_, i) => (
          <NodeProvider key={i} nodeId={`database-${i}`}>
            <span>{`embedded ${i}`}</span>
          </NodeProvider>
        ))}
      </NodeProvider>
    </WorkspaceContext.Provider>
  );
  return { executeQuery };
};

const idReads = (executeQuery: ReturnType<typeof vi.fn>, id: string) =>
  executeQuery.mock.calls
    .map(([query]) => query as BackendQuery)
    .filter((query) =>
      query.filters.some(
        (filter) =>
          filter.field[0] === 'id' &&
          filter.operator === 'eq' &&
          filter.value === id
      )
    ).length;

it('reads the page and the space once however many databases the page embeds', async () => {
  const one = mount(1);
  expect(await screen.findByText('embedded 0')).toBeTruthy();
  const sixteen = mount(16);
  expect(await screen.findByText('embedded 15')).toBeTruthy();

  for (const id of [pageId, spaceId]) {
    expect(idReads(one.executeQuery, id)).toBe(1);
    expect(idReads(sixteen.executeQuery, id)).toBe(1);
  }
});

it('still resolves a node whose parent is not the surrounding one', async () => {
  const { executeQuery } = mount(1);
  expect(await screen.findByText('embedded 0')).toBeTruthy();
  // The page itself has no resolved ancestor around it, so its own parent is
  // still read from the store.
  expect(idReads(executeQuery, spaceId)).toBeGreaterThan(0);
});

const localWorkspace = (initialData: LocalNode[]) =>
  ({
    accountId: 'account',
    workspaceId: 'workspace',
    userId,
    collections: {
      nodes: createCollection(
        localOnlyCollectionOptions<LocalNode>({
          getKey: (row) => row.id,
          initialData,
        })
      ),
    },
  }) as unknown as ContextType<typeof WorkspaceContext>;

it('does not carry the surrounding page into a shared collection without it', async () => {
  const outer = localWorkspace([space, page]);
  const shared = localWorkspace([database(0)]);
  render(
    <WorkspaceContext.Provider value={outer}>
      <NodeProvider nodeId={pageId}>
        <WorkspaceContext.Provider value={shared}>
          <NodeProvider nodeId={pageId} fallback={<span>Missing page</span>}>
            Wrong page
          </NodeProvider>
          <NodeProvider
            nodeId="database-0"
            fallback={<span>Missing parent</span>}
          >
            Wrong parent
          </NodeProvider>
        </WorkspaceContext.Provider>
      </NodeProvider>
    </WorkspaceContext.Provider>
  );
  await screen.findByText('Missing page');
  await screen.findByText('Missing parent');
  expect(screen.queryByText(/^Wrong/)).toBeNull();
});

it('resolves the current user and reacts to group access being revoked', async () => {
  const outer = localWorkspace([space, page]);
  const inner = { ...outer, userId: 'second', accountId: 'other' };
  const tree = (allowed: boolean) => (
    <WorkspaceContext.Provider value={outer}>
      <NodeProvider nodeId={pageId}>
        <WorkspaceContext.Provider
          value={{
            ...inner,
            groupRoles: allowed ? { [spaceId]: 'viewer' } : {},
          }}
        >
          <NodeProvider nodeId={pageId} fallback={<span>Revoked</span>}>
            Group page
          </NodeProvider>
        </WorkspaceContext.Provider>
      </NodeProvider>
    </WorkspaceContext.Provider>
  );
  const mounted = render(tree(true));
  await screen.findByText('Group page');
  mounted.rerender(tree(false));
  await screen.findByText('Revoked');
  expect(screen.queryByText('Group page')).toBeNull();
});

it('respects chat being disabled inside an already resolved channel', async () => {
  const workspace = localWorkspace([
    space,
    { ...page, type: 'channel' } as LocalNode,
  ]);
  render(
    <WorkspaceContext.Provider value={workspace}>
      <NodeProvider nodeId={pageId}>
        <ServerContext.Provider
          value={
            { attributes: { chatEnabled: false } } as ContextType<
              typeof ServerContext
            >
          }
        >
          <NodeProvider nodeId={pageId}>Chat content</NodeProvider>
        </ServerContext.Provider>
      </NodeProvider>
    </WorkspaceContext.Provider>
  );
  await screen.findByText(/Chat is turned off/);
  expect(screen.queryByText('Chat content')).toBeNull();
});

it('resolves the new root after an embedded database moves', async () => {
  const workspace = localWorkspace([
    space,
    page,
    database(0),
    { ...space, id: 'other', rootId: 'other', collaborators: {} } as LocalNode,
  ]);
  render(
    <WorkspaceContext.Provider value={workspace}>
      <NodeProvider nodeId={pageId}>
        <NodeProvider
          nodeId="database-0"
          fallback={<span>Not accessible</span>}
        >
          Embedded
        </NodeProvider>
      </NodeProvider>
    </WorkspaceContext.Provider>
  );
  await screen.findByText('Embedded');
  act(() => {
    workspace.collections.nodes.update('database-0', (draft) => {
      if (draft.type === 'database') {
        draft.parentId = 'other';
        draft.rootId = 'other';
      }
    });
  });
  await screen.findByText('Not accessible');
  expect(screen.queryByText('Embedded')).toBeNull();
});
