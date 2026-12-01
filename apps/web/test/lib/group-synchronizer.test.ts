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
