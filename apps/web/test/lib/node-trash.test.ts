import { HTTPError } from 'ky';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { NodeTrashMutationHandler } from '@colanode/client/handlers/mutations/nodes/node-trash';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const restored = {
  nodeId: 'n',
  status: 'restored',
  movedTo: null,
  message: null,
};

it('goes on once the server takes requests again', async () => {
  const refusal = new HTTPError(
    new Response(null, { status: 429, headers: { 'Retry-After': '15' } }),
    new Request('http://localhost'),
    {} as never
  );
  const json = vi
    .fn()
    .mockRejectedValueOnce(refusal)
    .mockResolvedValue({ results: [restored] });
  const handler = new NodeTrashMutationHandler({
    getWorkspace: () => ({
      workspaceId: 'w',
      account: { client: { post: () => ({ json }) } },
    }),
  } as never);
  const answer = handler.handleMutation({
    type: 'node.trash',
    action: 'restore',
    userId: 'u',
    nodeIds: ['n'],
  });
  await vi.advanceTimersByTimeAsync(14_000);
  expect(json).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await answer).toEqual({ action: 'restore', result: [restored] });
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
      nodeIds: ['n'],
    });

  const first = restore();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await first).toEqual({ action: 'restore', result: null });
  const second = restore();
  finish({ results: [restored] });
  expect(await second).toEqual({ action: 'restore', result: [restored] });
  expect(post).toHaveBeenCalledTimes(1);

  void restore();
  await vi.advanceTimersByTimeAsync(0);
  expect(post).toHaveBeenCalledTimes(2);
});
