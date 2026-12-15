import { expect, it, vi } from 'vitest';

import { WorkspaceRootHeadersQueryHandler } from '@colanode/client/handlers/queries/workspaces/workspace-root-headers';

const input = { type: 'workspace.root-headers', userId: 'member' } as const;
const first = { id: 'space1', kind: 'space', name: 'First' };
const second = { id: 'chat2', kind: 'chat', name: null };
const reply = (data: unknown, status = 200) => ({
  status,
  json: async () => data,
});
const setup = () => {
  const get = vi.fn();
  const getWorkspace = vi.fn(() => ({
    workspaceId: 'workspace',
    account: { client: { get } },
  }));
  const handler = new WorkspaceRootHeadersQueryHandler({
    getWorkspace,
  } as never);
  return { get, getWorkspace, handler };
};

it('reads just the requested page without local nodes, body requests or a sync cursor', async () => {
  const { get, getWorkspace, handler } = setup();
  const page = { items: [first], nextCursor: first.id };
  const last = { items: [second], nextCursor: null };
  get.mockResolvedValueOnce(reply(page)).mockResolvedValueOnce(reply(last));
  expect(await handler.handleQuery(input)).toEqual({ kind: 'headers', page });
  expect(getWorkspace).toHaveBeenCalledWith('member');
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith(
    'v1/workspaces/workspace/root-headers',
    expect.objectContaining({
      searchParams: undefined,
      timeout: 10000,
      retry: 0,
    })
  );
  expect(
    await handler.handleQuery({ ...input, cursor: page.nextCursor })
  ).toEqual({ kind: 'headers', page: last });
  expect(get).toHaveBeenLastCalledWith(
    'v1/workspaces/workspace/root-headers',
    expect.objectContaining({ searchParams: { cursor: 'space1' } })
  );
  expect(get).toHaveBeenCalledTimes(2);
});

it('distinguishes an authorized empty directory from access loss, legacy servers and timeouts', async () => {
  const { get, handler } = setup();
  const page = { items: [], nextCursor: null };
  get
    .mockResolvedValueOnce(reply(page))
    .mockResolvedValueOnce(reply(page, 403))
    .mockResolvedValueOnce(reply(page, 404))
    .mockRejectedValueOnce(new Error('timeout'));
  expect(await handler.handleQuery(input)).toEqual({ kind: 'headers', page });
  for (const kind of ['denied', 'unavailable', 'unavailable']) {
    expect(await handler.handleQuery(input)).toEqual({ kind });
  }
});

it('rejects invalid, oversized or non-advancing pages', async () => {
  const { get, handler } = setup();
  for (const page of [
    { items: [{ ...first, kind: 'record' }], nextCursor: null },
    {
      items: Array.from({ length: 41 }, (_, i) => ({ ...first, id: 's' + i })),
      nextCursor: null,
    },
    { items: [first], nextCursor: first.id },
    { items: [], nextCursor: 'more' },
  ]) {
    get.mockResolvedValueOnce(reply(page));
    expect(await handler.handleQuery({ ...input, cursor: first.id })).toEqual({
      kind: 'unavailable',
    });
  }
});
