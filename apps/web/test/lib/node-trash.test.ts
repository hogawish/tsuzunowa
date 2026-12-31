import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { NodeTrashMutationHandler } from '@colanode/client/handlers/mutations/nodes/node-trash';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it('goes on waiting for the same restore when it takes long', async () => {
  let finish = (_: object) => {};
  const post = vi.fn(() => ({
    json: () => new Promise((resolve) => (finish = resolve)),
  }));
  const handler = new NodeTrashMutationHandler({
    getWorkspace: () => ({ workspaceId: 'w', account: { client: { post } } }),
  } as never);
  const restore = () =>
    handler.handleMutation({
      type: 'node.trash',
      action: 'restore',
      userId: 'u',
      nodeId: 'n',
    });

  const first = restore();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await first).toEqual({ action: 'restore', result: null });
  const second = restore();
  const result = { status: 'restored', movedTo: null };
  finish(result);
  expect(await second).toEqual({ action: 'restore', result });
  expect(post).toHaveBeenCalledTimes(1);

  void restore();
  await vi.advanceTimersByTimeAsync(0);
  expect(post).toHaveBeenCalledTimes(2);
});
