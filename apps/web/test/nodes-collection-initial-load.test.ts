import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodesCollection } from '@colanode/ui/collections/nodes';

// Everything on screen waits for this one read, so what it does when the
// read fails decides whether the person sees a workspace, an empty one, or
// a spinner that never stops.

const errors: unknown[][] = [];
const toasts: { message: string; retry?: () => void }[] = [];

vi.mock('sonner', () => ({
  toast: {
    error: (message: string, options?: { action?: { onClick: () => void } }) =>
      toasts.push({ message, retry: options?.action?.onClick }),
  },
}));

const node = (id: string) => ({
  id,
  type: 'space',
  parentId: null,
  rootId: id,
  localRevision: '1',
  serverRevision: '1',
  attributes: { type: 'space', name: id },
  createdAt: '2026-01-01',
  createdBy: 'u1',
  updatedAt: null,
  updatedBy: null,
});

let executeQuery: () => Promise<unknown[]>;
let calls = 0;

beforeEach(() => {
  calls = 0;
  errors.length = 0;
  toasts.length = 0;
  vi.spyOn(console, 'error').mockImplementation((...args) => {
    errors.push(args);
  });
  vi.useFakeTimers();
  Object.assign(globalThis.window, {
    colanode: {
      executeQuery: () => {
        calls++;
        return executeQuery();
      },
    },
    eventBus: { subscribe: () => 'subscription', unsubscribe: () => {} },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settle = async (collection: { preload: () => Promise<unknown> }) => {
  const preloaded = collection.preload();
  await vi.advanceTimersByTimeAsync(5_000);
  await preloaded;
};

describe('the one read every screen waits for', () => {
  it('is ready with nothing in it when the workspace is empty', async () => {
    executeQuery = () => Promise.resolve([]);
    const collection = createNodesCollection('u1');

    await settle(collection);

    expect(collection.size).toBe(0);
    expect(calls).toBe(1);
    // An empty workspace is an answer, not a failure: nothing is said.
    expect(toasts).toHaveLength(0);
  });

  it('tries again, and says nothing when the retry answers', async () => {
    executeQuery = () =>
      calls === 1
        ? Promise.reject(new Error('database busy'))
        : Promise.resolve([node('s1')]);
    const collection = createNodesCollection('u1');

    await settle(collection);

    expect(collection.size).toBe(1);
    expect(calls).toBe(2);
    expect(toasts).toHaveLength(0);
  });

  it('stops waiting when it keeps failing, and says so', async () => {
    executeQuery = () => Promise.reject(new Error('database gone'));
    const collection = createNodesCollection('u1');

    await settle(collection);

    // The screen is released -- otherwise it waits for ever -- and because
    // an unread workspace now looks exactly like an empty one, the person
    // is told, with a way to ask again.
    expect(collection.size).toBe(0);
    expect(calls).toBe(4);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.retry).toBeTypeOf('function');
    expect(errors).toHaveLength(1);
  });

  it('asks only once while an answer is still coming', async () => {
    let release: ((nodes: unknown[]) => void) | undefined;
    executeQuery = () =>
      new Promise<unknown[]>((resolve) => {
        release = resolve;
      });
    const collection = createNodesCollection('u1');

    const preloaded = collection.preload();
    await vi.advanceTimersByTimeAsync(5_000);
    release?.([node('s1'), node('s2')]);
    await vi.advanceTimersByTimeAsync(0);
    await preloaded;

    expect(collection.size).toBe(2);
    expect(calls).toBe(1);
  });

  it('retries an error preparing the result before writing any rows', async () => {
    const broken = {
      ...node('broken'),
      get id(): string {
        throw new Error('failure during initial row apply');
      },
    };
    executeQuery = () =>
      Promise.resolve(calls === 1 ? [node('s1'), broken] : [node('s1'), node('s2')]);
    const collection = createNodesCollection('u1');

    await settle(collection);

    expect(collection.size).toBe(2);
    expect(calls).toBe(2);
    expect(toasts).toHaveLength(0);
  });

  it('releases the screen and recovers through one manual retry after apply failures', async () => {
    const broken = {
      ...node('broken'),
      get id(): string {
        throw new Error('failure during initial row apply');
      },
    };
    executeQuery = () => Promise.resolve([node('s1'), broken]);
    const collection = createNodesCollection('u1');

    await settle(collection);

    expect(collection.size).toBe(0);
    expect(calls).toBe(4);
    expect(toasts).toHaveLength(1);

    executeQuery = () => Promise.resolve([node('s1'), node('s2')]);
    toasts[0]!.retry!();
    toasts[0]!.retry!();
    await vi.advanceTimersByTimeAsync(0);

    expect(collection.size).toBe(2);
    expect(calls).toBe(5);
    expect(toasts).toHaveLength(1);
  });
});
