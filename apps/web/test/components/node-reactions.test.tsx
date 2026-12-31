import { createLiveQueryCollection, eq } from '@tanstack/react-db';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Event, NodeReaction } from '@colanode/client/types';
import { createNodeReactionsCollection } from '@colanode/ui/collections/node-reactions';

const make = (collaboratorId: string, createdAt = '2026-01-01') =>
  ({
    nodeId: 'message',
    collaboratorId,
    rootId: 'root',
    reaction: 'like',
    createdAt,
  }) satisfies NodeReaction;

const wait = () => new Promise((resolve) => setTimeout(resolve, 20));

const listeners = new Map<string, (event: Event) => void>();
const executeQuery = vi.fn<() => Promise<NodeReaction[]>>();
const publish = (type: 'created' | 'deleted', nodeReaction: NodeReaction) => {
  for (const listener of listeners.values())
    listener({
      type: `node.reaction.${type}`,
      workspace: { workspaceId: 'workspace', userId: 'user', accountId: 'a' },
      nodeReaction,
    } as Event);
};

/** A read that is answered when the test says so. */
const holdRead = () => {
  const { promise, resolve, reject } = Promise.withResolvers<NodeReaction[]>();
  executeQuery.mockReturnValueOnce(promise);
  return { resolve, reject };
};

let reactions: ReturnType<typeof createNodeReactionsCollection>;
beforeEach(() => {
  executeQuery.mockReset().mockResolvedValue([make('ann')]);
  vi.stubGlobal('eventBus', {
    subscribe: (listener: (event: Event) => void) => {
      const id = crypto.randomUUID();
      listeners.set(id, listener);
      return id;
    },
    unsubscribe: (id: string) => listeners.delete(id),
  });
  vi.stubGlobal('colanode', { executeQuery });
  reactions = createNodeReactionsCollection('user');
});
afterEach(async () => {
  await reactions.cleanup();
  listeners.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** What a message shows while it is on screen. */
const open = () => {
  const query = createLiveQueryCollection({
    startSync: true,
    query: (q) =>
      q
        .from({ reactions })
        .where(({ reactions }) => eq(reactions.nodeId, 'message')),
  });
  return {
    shown: async () => {
      await wait();
      return query.toArray.map((item) => item.collaboratorId).sort();
    },
    isLoading: () => query.isLoadingSubset,
    close: () => query.cleanup(),
  };
};

it('shows reactions again after nothing has used them for a while', async () => {
  const first = open();
  expect(await first.shown()).toEqual(['ann']);
  await first.close();
  // Done by the library when nothing has used the collection for five minutes.
  await reactions.cleanup();
  expect(await open().shown()).toEqual(['ann']);
  expect(executeQuery).toHaveBeenCalledTimes(2);
});

it('reads once for as long as it is kept', async () => {
  const [first, second] = [open(), open()];
  expect(await first.shown()).toEqual(['ann']);
  expect(await second.shown()).toEqual(['ann']);
  await first.close();
  await second.close();
  expect(await open().shown()).toEqual(['ann']);
  expect(executeQuery).toHaveBeenCalledTimes(1);
});

it('stops waiting when a read fails, and reads again when shown again', async () => {
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  executeQuery.mockRejectedValueOnce(new Error('busy'));
  const first = open();
  expect(await first.shown()).toEqual([]);
  expect(first.isLoading()).toBe(false);
  expect(report).toHaveBeenCalledOnce();
  await first.close();
  expect(await open().shown()).toEqual(['ann']);
});

it('drops what went away between a failed read and the next', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const read = holdRead();
  const first = open();
  await wait();
  publish('created', make('bob'));
  read.reject(new Error('busy'));
  expect(await first.shown()).toEqual(['bob']);
  await first.close();
  expect(await open().shown()).toEqual(['ann']);
});

it('takes in what changes during a read, which is newer than the answer', async () => {
  const read = holdRead();
  const message = open();
  await wait();
  publish('created', make('bob', '2026-01-02'));
  publish('deleted', make('cat'));
  expect(await message.shown()).toEqual(['bob']);
  read.resolve([make('ann'), make('bob'), make('cat')]);
  expect(await message.shown()).toEqual(['ann', 'bob']);
  expect(reactions.toArray.find((x) => x.collaboratorId === 'bob')).toEqual(
    expect.objectContaining({ createdAt: '2026-01-02' })
  );
});

it('accepts a reaction that is told a second time with other details', async () => {
  const message = open();
  expect(await message.shown()).toEqual(['ann']);
  publish('created', make('ann', '2026-01-03'));
  publish('deleted', make('nobody'));
  publish('created', make('bob'));
  expect(await message.shown()).toEqual(['ann', 'bob']);
});

it('leaves out an answer that comes after the cleanup', async () => {
  const read = holdRead();
  const first = open();
  await wait();
  await first.close();
  await reactions.cleanup();
  const again = open();
  expect(await again.shown()).toEqual(['ann']);
  read.resolve([make('old')]);
  expect(await again.shown()).toEqual(['ann']);
});
