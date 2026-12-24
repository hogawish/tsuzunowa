import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { reportUnsaved } from '@colanode/ui/lib/nodes';

const make = (type: string, id: string) =>
  ({
    id,
    type,
    parentId: 'parent',
    rootId: 'space',
    name: id,
    index: 'a0',
    layout: 'table',
    fields: {},
    localRevision: '0',
    serverRevision: '0',
  }) as unknown as LocalNode;

const collection = async (result: unknown) => {
  const mutate = vi.fn(async (_input: { nodeId: string }) => result);
  vi.stubGlobal('colanode', {
    executeQuery: async () => [make('page', 'stored')],
    executeMutation: mutate,
  });
  vi.stubGlobal('eventBus', { subscribe: () => 'id', unsubscribe: vi.fn() });
  const nodes = createNodesCollection('user');
  await nodes.preload();
  return { nodes, mutate };
};
const rename = (draft: { name?: string | null }) => {
  draft.name = 'Renamed';
};

afterEach(() => vi.unstubAllGlobals());

describe.each([
  ['the call fails', { success: false, error: { message: 'No' } }],
  ['the write is refused', { success: true, output: { success: false } }],
])('when %s', (_, result) => {
  it.each(['page', 'folder', 'channel', 'record', 'space', 'database_view'])(
    'a new %s does not reject for a caller that did not ask',
    async (type) => {
      const { nodes, mutate } = await collection(result);
      await expect(
        nodes.insert(make(type, 'new')).isPersisted.promise
      ).resolves.toBeDefined();
      expect(mutate).toHaveBeenCalledOnce();
      await nodes.cleanup();
    }
  );

  it('still sends every node that is created together', async () => {
    const { nodes, mutate } = await collection(result);
    await nodes.insert([
      make('database', 'database'),
      make('database_view', 'view'),
    ]).isPersisted.promise;
    expect(mutate.mock.calls.map(([input]) => input.nodeId)).toEqual([
      'database',
      'view',
    ]);
    await nodes.cleanup();
  });

  it('rejects a write whose caller asked for the result', async () => {
    const { nodes } = await collection(result);
    await expect(
      nodes.insert(make('page', 'new'), { metadata: reportUnsaved }).isPersisted
        .promise
    ).rejects.toThrow('Could not save the new node.');
    expect(nodes.has('new')).toBe(false);

    await expect(
      nodes.update('stored', { metadata: reportUnsaved }, rename as never)
        .isPersisted.promise
    ).rejects.toThrow('Could not save the changed node.');
    expect(nodes.get('stored')).toMatchObject({ name: 'stored' });
    await nodes.cleanup();
  });

  it('does not reject an update for a caller that did not ask', async () => {
    const { nodes, mutate } = await collection(result);
    await expect(
      nodes.update('stored', rename as never).isPersisted.promise
    ).resolves.toBeDefined();
    expect(mutate).toHaveBeenCalledOnce();
    await nodes.cleanup();
  });
});

it('accepts a saved write whose caller asked for the result', async () => {
  const { nodes } = await collection({
    success: true,
    output: { success: true },
  });
  const { isPersisted } = nodes.insert(make('page', 'new'), {
    metadata: reportUnsaved,
  });
  await expect(isPersisted.promise).resolves.toBeDefined();
  await nodes.cleanup();
});
