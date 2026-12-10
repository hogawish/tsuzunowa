import { expect, it, vi } from 'vitest';

import { Synchronizer } from '@colanode/client/services/workspaces/synchronizer';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type { SynchronizerInputMessage } from '@colanode/core';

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
    account: { id: 'account', socket: { isConnected: () => true, send } },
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

it('retries when saving progress fails and ignores windows older than the saved cursor', async () => {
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
  const processor = vi.fn(async () => {});
  const workspace = {
    userId: 'member',
    workspaceId: 'workspace',
    account: { id: 'account', socket: { isConnected: () => true, send } },
    database: { selectFrom: () => readChain, insertInto: () => writeChain },
  };
  const synchronizer = new Synchronizer(
    workspace as unknown as WorkspaceService,
    { type: 'node.updates', rootId: 'space' },
    'space.node.updates',
    processor
  );
  const control = synchronizer as unknown as {
    handleMessage: (message: unknown) => void;
    processing: Promise<void> | null;
  };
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

    await receive(['2', '3']);
    expect(processor).toHaveBeenCalledExactlyOnceWith({ cursor: '3' });
    expect(persisted).toBe('3');
  } finally {
    synchronizer.destroy();
    warn.mockRestore();
    vi.useRealTimers();
  }
});
