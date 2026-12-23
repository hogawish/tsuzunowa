import { render, screen } from '@testing-library/react';
import type { ContextType } from 'react';
import { expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { NodeProvider } from '@colanode/ui/components/nodes/node-provider';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@colanode/ui/lib/nodes', () => ({ applyNodeTransaction: vi.fn() }));
vi.mock('@colanode/ui/hooks/use-roots-syncing', () => ({
  useRootsSyncing: () => false,
}));
vi.mock('@colanode/ui/contexts/server', () => ({ useChatEnabled: () => true }));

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
  const rows = [space, page, ...Array.from({ length: embeds }, (_, i) => database(i))];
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
  const four = mount(4);
  expect(await screen.findByText('embedded 3')).toBeTruthy();

  expect(idReads(four.executeQuery, pageId)).toBe(
    idReads(one.executeQuery, pageId)
  );
  expect(idReads(four.executeQuery, spaceId)).toBe(
    idReads(one.executeQuery, spaceId)
  );
});

it('still resolves a node whose parent is not the surrounding one', async () => {
  const { executeQuery } = mount(1);
  expect(await screen.findByText('embedded 0')).toBeTruthy();
  // The page itself has no resolved ancestor around it, so its own parent is
  // still read from the store.
  expect(idReads(executeQuery, spaceId)).toBeGreaterThan(0);
});
