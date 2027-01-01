import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { makeUpLeftChanges } from '@colanode/ui/lib/left-changes';
import { applyNodeTransaction } from '@colanode/ui/lib/nodes';

const page = (name: string) =>
  ({
    id: 'page',
    type: 'page',
    name,
    parentId: 'space',
    rootId: 'space',
    serverRevision: 7,
  }) as unknown as LocalNode;

/** The store of a browser, which lists its keys as its own. */
class Store {
  [key: string]: unknown;
  getItem(key: string) {
    return this[key] ?? null;
  }
  setItem(key: string, value: string) {
    this[key] = value;
  }
  removeItem(key: string) {
    delete this[key];
  }
}
let store = new Store();
const left = () => Object.keys(store).length;

let answers: { input: object; ok: () => void; fail: () => void }[] = [];
const executeMutation = vi.fn(
  (input: object) =>
    new Promise((resolve, reject) =>
      answers.push({
        input,
        ok: () => resolve({ success: true, output: { success: true } }),
        fail: () => reject(new Error('no answer')),
      })
    )
);
let stop = () => {};

beforeEach(() => {
  answers = [];
  executeMutation.mockClear();
  store = new Store();
  vi.stubGlobal('localStorage', store);
  vi.stubGlobal('colanode', { executeMutation });
});
afterEach(async () => {
  for (const { ok } of answers) ok();
  await new Promise((resolve) => setTimeout(resolve));
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const write = (from: string, to: string) =>
  applyNodeTransaction('user', {
    mutations: [
      { type: 'update', key: 'page', original: page(from), modified: page(to) },
    ],
    isPersisted: { promise: Promise.resolve() },
  } as never);
const leave = () => window.dispatchEvent(new Event('pagehide'));
const edit = (from: string, to: string) => ({
  type: 'node.update',
  nodeId: 'page',
  before: expect.objectContaining({ name: from }),
  attributes: expect.objectContaining({ name: to }),
});

it('leaves nothing behind when a write ends', async () => {
  const written = write('Old', 'New');
  leave();
  expect(left()).toBe(1);
  answers[0]!.ok();
  await written;
  expect(left()).toBe(0);
  leave();
  expect(left()).toBe(0);
});

it('makes writes that were cut off in their order when the app opens', async () => {
  void write('Old', 'New');
  void write('New', 'Newer');
  leave();
  // The page is gone, and another one opens.
  stop = makeUpLeftChanges();
  await vi.waitFor(() => expect(answers).toHaveLength(3));
  expect(answers[2]!.input).toMatchObject({
    ...edit('Old', 'New'),
    unlessChangedSince: expect.any(String),
  });
  answers[2]!.ok();
  await vi.waitFor(() => expect(answers).toHaveLength(4));
  expect(answers[3]!.input).toMatchObject({
    ...edit('New', 'Newer'),
    unlessChangedSince: expect.any(String),
  });
  answers[3]!.ok();
  await vi.waitFor(() => expect(left()).toBe(0));
});

it('keeps a write for the next time when nobody answers', async () => {
  void write('Old', 'New');
  leave();
  stop = makeUpLeftChanges();
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[1]!.fail();
  await new Promise((resolve) => setTimeout(resolve));
  expect(left()).toBe(1);
});

it('makes a write once more on a page that comes back', async () => {
  const written = write('Old', 'New');
  leave();
  answers[0]!.fail();
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  expect(answers[1]!.input).toMatchObject({
    ...edit('Old', 'New'),
    unlessChangedSince: expect.any(String),
  });
  answers[1]!.ok();
  await written;
  expect(left()).toBe(0);
});

it('still says that a write is uncertain on a page nobody left', async () => {
  const written = write('Old', 'New');
  answers[0]!.fail();
  await expect(written).rejects.toThrow();
  expect(answers).toHaveLength(1);
});
