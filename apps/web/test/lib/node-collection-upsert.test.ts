import { createLiveQueryCollection, eq } from '@tanstack/react-db';
import { expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { createNodesCollection } from '@colanode/ui/collections/nodes';

it('refreshes a node from an overlapping subset instead of inserting a duplicate key', async () => {
  let node = {
    id: 'space',
    type: 'space',
    name: 'Initial',
    rootId: 'space',
    parentId: null,
    createdAt: '2026-12-01T00:00:00Z',
    createdBy: 'owner',
    updatedAt: null,
    updatedBy: null,
    localRevision: '0',
    serverRevision: '1',
    collaborators: {},
    hasDocument: false,
  } as LocalNode;
  window.colanode = {
    executeQuery: vi.fn(async () => [structuredClone(node)]),
  } as never;
  window.eventBus = {
    subscribe: () => 'node-collection-test',
    unsubscribe: () => {},
  } as never;
  const nodes = createNodesCollection('actor');
  await nodes.preload();
  expect(nodes.get('space')?.name).toBe('Initial');
  node = { ...node, name: 'Refreshed', hasDocument: true } as LocalNode;
  const selected = createLiveQueryCollection({
    query: (q) =>
      q.from({ node: nodes }).where(({ node }) => eq(node.id, 'space')),
  });
  await selected.preload();
  expect(nodes.get('space')?.name).toBe('Refreshed');
  expect(nodes.get('space')?.hasDocument).toBe(true);
  await selected.cleanup();
  await nodes.cleanup();
});
