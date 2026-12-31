import { expect, it, vi } from 'vitest';

import { eventBus } from '@colanode/client/lib/event-bus';
import { Synchronizer } from '@colanode/client/services/workspaces/synchronizer';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type { SynchronizerInputMessage } from '@colanode/core';

it('resumes the full stream from its last cursor after a chat-disabled interval', async () => {
  const key = 'space.node.updates';
  const persisted = new Map([[key, '5']]);
  let selectedKey = '';
  const read = {
    select: () => read,
    where: (_column: string, _op: string, value: string) => {
      selectedKey = value;
      return read;
    },
    executeTakeFirst: async () => {
      const value = persisted.get(selectedKey);
      return value === undefined ? undefined : { value };
    },
  };
  let queued: { key: string; value: string };
  const write = {
    values: (value: typeof queued) => {
      queued = value;
      return write;
    },
    onConflict: () => write,
    execute: async () => {
      persisted.set(queued.key, queued.value);
    },
  };
  const send = vi.fn((_message: SynchronizerInputMessage) => true);
  const socket = { isConnected: () => true, chatEnabled: true, send };
  const workspace = {
    userId: 'member',
    account: { id: 'account', app: {}, socket },
    database: { selectFrom: () => read, insertInto: () => write },
  };
  const processor = vi.fn(async (_data: unknown) => {});
  const synchronizer = new Synchronizer(
    workspace as unknown as WorkspaceService,
    { type: 'node.updates', rootId: 'space' },
    key,
    processor
  );
  const control = synchronizer as unknown as {
    initConsumer: () => void;
    handleMessage: (message: unknown) => void;
    processing: Promise<void> | null;
  };
  const last = () => send.mock.lastCall![0];
  const receive = async (source: SynchronizerInputMessage, cursor: string) => {
    control.handleMessage({
      type: 'synchronizer.output',
      userId: 'member',
      id: source.id,
      items: [{ cursor, data: { revision: cursor } }],
    });
    await control.processing;
  };
  try {
    await synchronizer.init();
    const full = last();
    expect(full).toMatchObject({ cursor: '5', chatEnabled: true });
    socket.chatEnabled = false;
    control.initConsumer();
    await vi.waitFor(() =>
      expect(last()).toMatchObject({ cursor: '5', chatEnabled: false })
    );
    const restricted = last();
    expect(restricted.id).not.toBe(full.id);
    await receive(full, '6');
    expect(processor).not.toHaveBeenCalled();
    await receive(restricted, '9');
    expect(persisted.get(`${key}.chat-disabled`)).toBe('9');
    expect(persisted.get(key)).toBe('5');

    socket.chatEnabled = true;
    control.initConsumer();
    await vi.waitFor(() =>
      expect(last()).toMatchObject({ cursor: '5', chatEnabled: true })
    );
    processor.mockClear();
    await receive(restricted, '12');
    expect(processor).not.toHaveBeenCalled();
    await receive(last(), '7');
    expect(processor).toHaveBeenCalledExactlyOnceWith({ revision: '7' });
    expect(persisted.get(key)).toBe('7');
  } finally {
    synchronizer.destroy();
  }
});

it('drains an in-flight processor when revoked and never resumes a destroyed root synchronizer', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const process = vi.fn(async () => {
    await held;
  });
  const execute = vi.fn(async () => []);
  type Chain = {
    select: () => Chain;
    where: () => Chain;
    values: () => Chain;
    onConflict: () => Chain;
    execute: typeof execute;
    executeTakeFirst: () => Promise<undefined>;
  };
  const chain: Chain = {
    select: () => chain,
    where: () => chain,
    values: () => chain,
    onConflict: () => chain,
    execute,
    executeTakeFirst: async () => undefined,
  };
  const send = vi.fn((_message: SynchronizerInputMessage) => true);
  const workspace = {
    userId: 'member',
    workspaceId: 'workspace',
    account: {
      id: 'account',
      app: {},
      socket: { isConnected: () => true, send },
    },
    database: {
      selectFrom: () => chain,
      insertInto: vi.fn(() => chain),
      deleteFrom: () => chain,
    },
  };
  const synchronizer = new Synchronizer(
    workspace as unknown as WorkspaceService,
    { type: 'node.updates', rootId: 'space' },
    'space.node.updates',
    process
  );
  await synchronizer.init();
  const initial = send.mock.calls[0]![0];
  (
    synchronizer as unknown as { handleMessage: (message: unknown) => void }
  ).handleMessage({
    type: 'synchronizer.output',
    id: initial.id,
    userId: 'member',
    items: [
      { cursor: '1', data: {} },
      { cursor: '2', data: {} },
    ],
  });
  expect(process).toHaveBeenCalledTimes(1);
  // A duplicate window must not replace the active task that revoke drains.
  (
    synchronizer as unknown as { handleMessage: (message: unknown) => void }
  ).handleMessage({
    type: 'synchronizer.output',
    id: initial.id,
    userId: 'member',
    items: [{ cursor: '1', data: {} }],
  });
  let drained = false;
  const deletion = synchronizer.delete().then(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(drained).toBe(false);
  release();
  await deletion;
  expect(synchronizer.caughtUp).toBe(false);
  expect(process).toHaveBeenCalledTimes(1);
  expect(workspace.database.insertInto).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
  (
    synchronizer as unknown as { handleMessage: (message: unknown) => void }
  ).handleMessage({
    type: 'synchronizer.output',
    id: initial.id,
    items: [{ cursor: '3', data: {} }],
  });
  expect(process).toHaveBeenCalledTimes(1);
});

it('retries from a durable cursor and pauses on a repeatedly failing item', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let persisted = '0';
  let queued = '0';
  const execute = vi
    .fn(async () => {
      persisted = queued;
    })
    .mockRejectedValueOnce(new Error('temporary database write failure'));
  const readChain = {
    select: () => readChain,
    where: () => readChain,
    executeTakeFirst: async () => ({ value: persisted }),
  };
  const writeChain = {
    values: ({ value }: { value: string }) => {
      queued = value;
      return writeChain;
    },
    onConflict: () => writeChain,
    execute,
  };
  const send = vi.fn((_message: SynchronizerInputMessage) => true);
  let processingFails = true;
  const processor = vi.fn(async (item: { cursor: string }) => {
    if (processingFails && item.cursor === '5') throw new Error('Invalid item');
  });
  const workspace = {
    userId: 'member',
    workspaceId: 'workspace',
    workspace: { name: 'Synthetic workspace' },
    account: {
      id: 'account',
      app: {},
      socket: { isConnected: () => true, send },
    },
    database: { selectFrom: () => readChain, insertInto: () => writeChain },
  };
  const synchronizer = new Synchronizer(
    workspace as unknown as WorkspaceService,
    { type: 'node.updates', rootId: 'space' },
    'space.node.updates',
    (data) => processor(data as unknown as { cursor: string })
  );
  const control = synchronizer as unknown as {
    handleMessage: (message: unknown) => void;
    processing: Promise<void> | null;
  };
  const onSyncState = vi.fn();
  const subscription = eventBus.subscribe((event) => {
    if (
      event.type === 'sync.blocked' ||
      event.type === 'sync.blocked.cleared'
    ) {
      onSyncState(event);
    }
  });
  try {
    await synchronizer.init();
    const receive = async (cursors: string[]) => {
      control.handleMessage({
        type: 'synchronizer.output',
        id: send.mock.calls[0]![0].id,
        userId: 'member',
        items: cursors.map((cursor) => ({ cursor, data: { cursor } })),
      });
      await control.processing;
    };

    await receive(['1', '2']);
    expect(persisted).toBe('0');
    expect(synchronizer.caughtUp).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(send.mock.lastCall?.[0].cursor).toBe('0');

    await receive(['1', '2']);
    expect(persisted).toBe('2');
    expect(send.mock.lastCall?.[0].cursor).toBe('2');
    processor.mockClear();
    await receive(['1', '2']);
    expect(processor).not.toHaveBeenCalled();
    expect(persisted).toBe('2');
    expect(synchronizer.caughtUp).toBe(false);

    await receive(['2', '3']);
    expect(processor).toHaveBeenCalledExactlyOnceWith({ cursor: '3' });
    expect(persisted).toBe('3');

    await receive(['4', '5', '6']);
    expect(persisted).toBe('4');
    for (const delay of [1000, 2000, 4000, 8000]) {
      const sends = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(send).toHaveBeenCalledTimes(sends);
      await vi.advanceTimersByTimeAsync(1);
      expect(send.mock.lastCall?.[0].cursor).toBe('4');
      await receive(['5', '6']);
      expect(synchronizer.caughtUp).toBe(false);
    }
    expect(onSyncState).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'sync.blocked' })
    );
    expect(persisted).toBe('4');
    expect(processor.mock.calls.some(([item]) => item.cursor === '6')).toBe(
      false
    );
    const sends = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(send).toHaveBeenCalledTimes(sends);
    // It goes on by itself, and says again that it is behind.
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(sends + 1);
    await receive(['5', '6']);
    expect(onSyncState).toHaveBeenCalledTimes(2);

    processingFails = false;
    eventBus.publish({
      type: 'account.connection.opened',
      accountId: 'account',
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(send.mock.lastCall?.[0].cursor).toBe('4');
    await receive(['5', '6']);
    expect(persisted).toBe('6');
    expect(onSyncState).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'sync.blocked.cleared' })
    );
  } finally {
    synchronizer.destroy();
    eventBus.unsubscribe(subscription);
    warn.mockRestore();
    vi.useRealTimers();
  }
});
