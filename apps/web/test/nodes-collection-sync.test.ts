import {
  createLiveQueryCollection,
  createPacedMutations,
  debounceStrategy,
  eq,
  inArray,
} from '@tanstack/react-db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { applyNodeTransaction } from '@colanode/ui/lib/nodes';

// A workspace arriving for the first time sends a change for every node in it.
// The page must stay usable meanwhile, and must end up showing what the local
// database holds.

const USER = 'u1';

const node = (id: string, extra: object = {}) =>
  ({
    id,
    type: 'record',
    name: id,
    parentId: 'db',
    databaseId: 'db',
    rootId: 'space',
    fields: {},
    localRevision: '1',
    serverRevision: '1',
    createdAt: '2026-01-01T00:00:00Z',
    createdBy: USER,
    updatedAt: null,
    updatedBy: null,
    ...extra,
  }) as unknown as LocalNode;

let listeners: ((event: unknown) => void)[] = [];
let stored: LocalNode[] = [];
let queries: { filters: { field: string[]; value: unknown }[] }[] = [];

const send = (type: string, value: LocalNode, userId = USER) =>
  listeners.forEach((listen) =>
    listen({ type, workspace: { userId }, node: value })
  );
const settle = () => vi.advanceTimersByTimeAsync(3_000);

const open = async () => {
  const nodes = createNodesCollection(USER);
  let changes = 0;
  nodes.subscribeChanges(() => changes++);
  void nodes.preload();
  await settle();
  changes = 0;
  return { nodes, changes: () => changes };
};
const recordsOf = async (
  nodes: ReturnType<typeof createNodesCollection>,
  databaseId: string
) => {
  const rows = createLiveQueryCollection({
    startSync: true,
    query: (q) =>
      q
        .from({ node: nodes })
        .where(({ node }) => eq(node.type, 'record'))
        .where(({ node }) =>
          eq((node as unknown as { databaseId: string }).databaseId, databaseId)
        ),
  });
  await settle();
  return rows;
};

beforeEach(() => {
  vi.useFakeTimers();
  listeners = [];
  stored = [];
  queries = [];
  Object.assign(globalThis.window, {
    colanode: {
      executeQuery: async (input: (typeof queries)[number]) => {
        queries.push(input);
        return structuredClone(
          stored.filter((item) =>
            input.filters.every(({ field, value }) => {
              const own = (item as unknown as Record<string, unknown>)[
                field[0]!
              ];
              return Array.isArray(value) ? value.includes(own) : value === own;
            })
          )
        );
      },
    },
    eventBus: {
      subscribe: (listen: (event: unknown) => void) => {
        listeners.push(listen);
        return 'subscription';
      },
      unsubscribe: () => {
        listeners = [];
      },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a workspace that is still arriving', () => {
  it('shows the first change at once and the ones after it together', async () => {
    const { nodes, changes } = await open();
    const rows = await recordsOf(nodes, 'db');

    send('node.created', node('r0'));
    expect(rows.has('r0')).toBe(true);
    const before = changes();
    for (let i = 1; i <= 500; i++) send('node.created', node('r' + i));
    expect(changes()).toBe(before);

    await settle();
    expect(rows.size).toBe(501);
    expect(changes()).toBe(before + 1);
  });

  it('does not take in what no screen asked for', async () => {
    const { nodes } = await open();
    const rows = await recordsOf(nodes, 'db');

    for (let i = 0; i < 100; i++)
      send('node.created', node('other' + i, { databaseId: 'elsewhere' }));
    send('node.created', node('mine'));
    send('node.created', node('later', { type: 'space', databaseId: null }));
    send('node.created', node('stranger'), 'u2');
    await settle();

    expect([...nodes.keys()].sort()).toEqual(['later', 'mine']);
    expect(rows.size).toBe(1);
  });

  it('reads what it left out when a screen asks for it', async () => {
    const { nodes } = await open();
    stored = [node('r1', { databaseId: 'elsewhere' })];
    send('node.created', stored[0]!);
    await settle();
    expect(nodes.has('r1')).toBe(false);

    const rows = await recordsOf(nodes, 'elsewhere');
    expect(rows.has('r1')).toBe(true);
    send('node.updated', node('r1', { name: 'New', localRevision: '2' }));
    await settle();
    expect(nodes.get('r1')?.name).toBe('New');
  });

  it('takes in a node once an update makes it match a screen', async () => {
    const { nodes } = await open();
    const rows = await recordsOf(nodes, 'db');
    send('node.created', node('r1', { databaseId: 'elsewhere' }));
    send('node.updated', node('r1', { localRevision: '2' }));
    await settle();
    expect(rows.has('r1')).toBe(true);
  });

  it('keeps the order of changes to one node', async () => {
    const { nodes } = await open();
    await recordsOf(nodes, 'db');

    send('node.created', node('first'));
    send('node.created', node('kept'));
    send('node.updated', node('kept', { name: 'Two', localRevision: '2' }));
    send('node.updated', node('kept', { name: 'Three', localRevision: '3' }));
    send('node.created', node('gone'));
    send('node.updated', node('gone', { localRevision: '2' }));
    send('node.deleted', node('gone', { localRevision: '2' }));
    send('node.created', node('back'));
    send('node.deleted', node('back'));
    send('node.created', node('back', { name: 'Again', localRevision: '3' }));
    await settle();

    expect(nodes.get('kept')?.name).toBe('Three');
    expect(nodes.has('gone')).toBe(false);
    expect(nodes.get('back')?.name).toBe('Again');
  });

  it('does not bring a deleted node back with an answer read before', async () => {
    const { nodes } = await open();
    // Never shown here, so there is nothing to remove, only to remember.
    send('node.deleted', node('gone'));
    stored = [node('gone'), node('r1')];
    const rows = await recordsOf(nodes, 'db');
    expect([...rows.keys()]).toEqual(['r1']);
  });

  it('does not put an older answer over a change still waiting', async () => {
    const { nodes } = await open();
    stored = [node('r1')];
    await recordsOf(nodes, 'db');
    send('node.updated', node('r1', { name: 'A', localRevision: '2' }));
    send('node.updated', node('r1', { name: 'B', localRevision: '3' }));
    // Another screen reads the row while the second change waits.
    const again = createLiveQueryCollection({
      startSync: true,
      query: (q) =>
        q.from({ node: nodes }).where(({ node }) => inArray(node.id, ['r1'])),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(again.get('r1')?.name).toBe('B');
    await settle();
    expect(nodes.get('r1')?.name).toBe('B');
  });

  it('shows the other changes when one cannot be applied', async () => {
    const { nodes } = await open();
    await recordsOf(nodes, 'db');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    send('node.created', node('r1'));
    const broken = node('broken');
    Object.defineProperty(broken, 'id', {
      get: () => {
        throw new Error('broken');
      },
    });
    send('node.created', broken);
    send('node.created', node('r2'));
    await settle();
    expect([...nodes.keys()].sort()).toEqual(['r1', 'r2']);
  });

  it('stops when the collection is cleaned up', async () => {
    const { nodes } = await open();
    await recordsOf(nodes, 'db');
    send('node.created', node('r1'));
    send('node.created', node('r2'));
    await nodes.cleanup();
    await settle();
    expect(nodes.size).toBe(0);
  });
});

it('shows a saved value without going back to the one before it', async () => {
  const { nodes } = await open();
  stored = [node('r1')];
  await recordsOf(nodes, 'db');
  Object.assign(window.colanode, {
    executeMutation: async () => {
      send('node.updated', node('r1', { name: 'Mine', localRevision: '2' }));
      return { success: true, output: { success: true } };
    },
  });
  // Changes are arriving, so the one for this write has to wait its turn.
  send('node.created', node('r2'));

  const shown: unknown[] = [];
  nodes.subscribeChanges(() => shown.push(nodes.get('r1')?.name));
  const mutate = createPacedMutations<string, LocalNode>({
    onMutate: (name) => {
      nodes.update('r1', (draft) => {
        (draft as { name: string }).name = name;
      });
    },
    mutationFn: ({ transaction }) => applyNodeTransaction(USER, transaction),
    strategy: debounceStrategy({ wait: 10 }),
  });
  const saved = mutate('Mine').isPersisted.promise;
  await vi.advanceTimersByTimeAsync(20);
  await saved;
  await settle();
  expect(nodes.get('r1')?.name).toBe('Mine');
  expect(new Set(shown)).toEqual(new Set(['Mine']));
});

it('reads nothing for a screen whose page is not known', async () => {
  const { nodes } = await open();
  stored = [node('r1'), node('r2')];
  queries = [];
  const rows = createLiveQueryCollection({
    startSync: true,
    query: (q) =>
      q
        .from({ node: nodes })
        .where(({ node }) => eq(node.id, undefined as never)),
  });
  await settle();
  expect(rows.size).toBe(0);
  expect(queries).toEqual([]);
  send('node.created', node('r3'));
  await settle();
  expect(nodes.size).toBe(0);
});

it('takes in rows a screen read by itself, so that they can be edited', async () => {
  const { nodes } = await open();
  nodes.utils.hold([node('r1')]);
  expect(nodes.has('r1')).toBe(true);
  send('node.updated', node('r1', { name: 'New', localRevision: '2' }));
  nodes.utils.hold([node('r1')]);
  await settle();
  expect(nodes.get('r1')?.name).toBe('New');
  send('node.deleted', node('r1'));
  await settle();
  nodes.utils.hold([node('r1')]);
  expect(nodes.has('r1')).toBe(false);
});
