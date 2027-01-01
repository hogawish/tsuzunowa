import { HTTPError } from 'ky';
import { afterEach, expect, it, vi } from 'vitest';

import { eventBus } from '@colanode/client/lib/event-bus';
import { RequestPace, SyncWaitError } from '@colanode/client/lib/sync-wait';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import { Synchronizer } from '@colanode/client/services/workspaces/synchronizer';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type {
  SynchronizerInput,
  SynchronizerInputMessage,
  SynchronizerOutputMessage,
} from '@colanode/core';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const refused = (headers: Record<string, string> = {}) =>
  new HTTPError(
    new Response(null, { status: 429, headers }),
    new Request('http://localhost'),
    {} as never
  );

const buildNodes = (answer: () => Promise<unknown>) => {
  const post = vi.fn(() => ({ json: answer }));
  const query: Record<string, unknown> = {
    execute: async () => [{ id: 'row' }],
  };
  for (const name of ['leftJoin', 'select', 'where']) query[name] = () => query;
  const insert = { values: vi.fn(() => insert), onConflict: () => insert } as {
    values: ReturnType<typeof vi.fn>;
    onConflict: () => unknown;
    execute: () => Promise<void>;
  };
  insert.execute = async () => {};
  const workspace = {
    workspaceId: 'workspace',
    fetchesNodeStates: true,
    account: { app: {}, client: { post } },
    database: { selectFrom: () => query, insertInto: () => insert },
  } as unknown as WorkspaceService;
  return { nodes: new NodeService(workspace), post, kept: insert.values };
};

it('lets requests through up to a number a minute', () => {
  const pace = new RequestPace(2);
  expect(pace.take(0)).toBe(0);
  expect(pace.take(10_000)).toBe(0);
  expect(pace.take(20_000)).toBe(40_000);
  expect(pace.take(60_000)).toBe(0);
  expect(pace.take(60_000)).toBe(10_000);
});

it('leaves requests to the user while a stream reads many rows', async () => {
  vi.useFakeTimers();
  const { nodes, post } = buildNodes(async () => ({ states: [] }));
  for (let batch = 0; batch < 60; batch++) {
    await nodes.prepareNodeStates(['row'], true);
  }
  await expect(nodes.prepareNodeStates(['row'], true)).rejects.toMatchObject({
    name: 'SyncWaitError',
    delay: 60_000,
  });
  expect(post).toHaveBeenCalledTimes(60);

  // Opening a page asks at once all the same.
  await nodes.prepareNodeStates(['row']);
  expect(post).toHaveBeenCalledTimes(61);

  vi.advanceTimersByTime(60_000);
  await nodes.prepareNodeStates(['row'], true);
  expect(post).toHaveBeenCalledTimes(62);
});

it('asks for no state that came with the updates', async () => {
  const { nodes, post, kept } = buildNodes(async () => ({ states: [] }));
  const state = (id: string) => ({ id, revision: '5', state: 'AAA=' });
  // The other one is not missing here, so it is not stored either.
  await expect(
    nodes.prepareNodeStates(['row', 'other'], true, [
      state('row'),
      state('other'),
    ])
  ).resolves.toBe(true);
  expect(post).not.toHaveBeenCalled();
  expect(kept).toHaveBeenCalledOnce();
  expect(kept.mock.calls[0]![0]).toMatchObject([{ id: 'row', revision: '5' }]);

  // It did not fit in the message.
  await nodes.prepareNodeStates(['row'], true, []);
  expect(post).toHaveBeenCalledOnce();
});

it('waits for as long as a server that refuses requests asks', async () => {
  const { nodes } = buildNodes(async () => {
    throw refused({ 'Retry-After': '42' });
  });
  await expect(nodes.prepareNodeStates(['row'], true)).rejects.toMatchObject({
    delay: 42_000,
  });
  // Nobody waits for this one, so it stays quiet.
  await expect(nodes.prepareNodeStates(['row'])).resolves.toBe(true);

  const other = buildNodes(async () => {
    throw new Error('offline');
  });
  await expect(other.nodes.prepareNodeStates(['row'], true)).resolves.toBe(
    true
  );
});

const buildSynchronizer = async () => {
  const send = vi.fn((_message: SynchronizerInputMessage) => true);
  const query: Record<string, unknown> = {
    executeTakeFirst: async () => undefined,
    execute: async () => [],
  };
  for (const name of ['select', 'where', 'values', 'onConflict'])
    query[name] = () => query;
  const processor = vi.fn(async () => {});
  const synchronizer = new Synchronizer(
    {
      userId: 'member',
      workspaceId: 'workspace',
      database: { selectFrom: () => query, insertInto: () => query },
      account: {
        id: 'account',
        app: {},
        socket: { isConnected: () => true, send },
      },
      workspace: { name: 'Synthetic' },
    } as unknown as WorkspaceService,
    { type: 'node.updates', rootId: 'root' },
    'test.node.updates',
    processor
  );
  const receive = (
    cursor: string,
    states?: SynchronizerOutputMessage<SynchronizerInput>['states']
  ) =>
    eventBus.publish({
      type: 'account.connection.message.received',
      accountId: 'account',
      message: {
        type: 'synchronizer.output',
        id: send.mock.lastCall![0].id,
        userId: 'member',
        items: [{ cursor, data: {} as never }],
        states,
      },
    });
  return { synchronizer, send, processor, receive };
};

it('has the states sent along for as long as some are missing', async () => {
  const { synchronizer, send, receive } = await buildSynchronizer();
  const onBatch = vi.fn(async () => true);
  synchronizer.onBatch = onBatch;
  try {
    await synchronizer.init();
    expect(send.mock.lastCall![0]).not.toHaveProperty('withStates');

    receive('1');
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.lastCall![0].withStates).toBe(true);

    const states = [{ id: 'row', revision: '2', state: 'AAA=' }];
    onBatch.mockResolvedValueOnce(false);
    receive('2', states);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    expect(onBatch).toHaveBeenLastCalledWith([{}], states);
    expect(send.mock.lastCall![0]).not.toHaveProperty('withStates');
  } finally {
    await synchronizer.close();
  }
});

it('goes on with the same batch after a wait, however often it waits', async () => {
  vi.useFakeTimers();
  const events: string[] = [];
  const subscription = eventBus.subscribe((event) => {
    events.push(event.type);
  });
  const { synchronizer, send, processor, receive } = await buildSynchronizer();
  synchronizer.onBatch = async () => {
    throw new SyncWaitError(5_000);
  };

  try {
    await synchronizer.init();
    // More often than a stream may fail before it stops for good.
    for (let round = 1; round <= 8; round++) {
      expect(send).toHaveBeenCalledTimes(round);
      receive('1');
      await vi.advanceTimersByTimeAsync(4_900);
      expect(send).toHaveBeenCalledTimes(round);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(send).toHaveBeenCalledTimes(9);
    expect(send.mock.lastCall![0]).toMatchObject({
      cursor: '0',
      withStates: true,
    });
    expect(processor).not.toHaveBeenCalled();
    expect(synchronizer.caughtUp).toBe(false);
    expect(events).not.toContain('sync.blocked');
  } finally {
    eventBus.unsubscribe(subscription);
    // Closing does not wait for the pause to end.
    await synchronizer.close();
  }
});
