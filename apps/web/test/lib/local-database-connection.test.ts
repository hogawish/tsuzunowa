import { afterEach, expect, it, vi } from 'vitest';

import type { Event as ClientEvent } from '@colanode/client/types';
import { LocalDatabaseConnection } from '@colanode/web/lib/local-database-connection';

vi.mock('comlink', () => ({
  wrap: (worker: { api: unknown }) => worker.api,
  proxy: <T>(value: T) => value,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const setup = () => {
  const workers: ReturnType<typeof createWorker>[] = [];
  const publish = vi.fn();
  const notify = vi.fn();
  vi.stubGlobal(
    'BroadcastChannel',
    class {
      postMessage() {}
      close() {}
    }
  );

  function createWorker() {
    return Object.assign(new EventTarget(), {
      terminate: vi.fn(),
      api: {
        getWindowId: async () => String(workers.length),
        init: async () => 'success',
        subscribe: vi.fn(async (_onEvent: (event: ClientEvent) => void) => ''),
        executeQueryAndSubscribe: vi.fn(async () => workers.length),
        executeMutation: vi.fn(() => new Promise(() => {})),
      },
    });
  }

  const bridge = new LocalDatabaseConnection(
    () => {
      const worker = createWorker();
      workers.push(worker);
      return worker as unknown as Worker;
    },
    publish,
    notify
  );
  return { bridge, workers, publish, notify };
};

it('reconnects active reads and never replays an ambiguous write', async () => {
  const { bridge, workers, publish, notify } = setup();
  await bridge.connect();
  await bridge.subscribe('visible', { type: 'workspace.list' });
  const oldWorker = workers[0]!;
  const prior = oldWorker.api.subscribe.mock.calls[0]![0];
  const saved = { success: true, output: null };
  let acknowledge: () => void = () => {};
  oldWorker.api.executeMutation.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        acknowledge = () => resolve(saved);
      })
  );
  const write = bridge.call(
    (api) =>
      api.executeMutation({
        type: 'metadata.update',
        namespace: 'x',
        key: 'y',
        value: 'z',
      }),
    true
  );
  const writeRejected = expect(write).rejects.toThrow(
    'result of this change is unknown'
  );
  await vi.waitFor(() =>
    expect(oldWorker.api.executeMutation).toHaveBeenCalledTimes(1)
  );
  oldWorker.dispatchEvent(new Event('error'));
  await writeRejected;
  await bridge.connect();
  acknowledge();

  expect(oldWorker.terminate).toHaveBeenCalledTimes(1);
  expect(workers).toHaveLength(2);
  expect(workers[1]!.api.executeMutation).not.toHaveBeenCalled();
  expect(notify.mock.calls.map(([status]) => status)).toEqual([
    'connecting',
    'ready',
    'connecting',
    'ready',
  ]);
  await vi.waitFor(() =>
    expect(publish).toHaveBeenCalledWith({
      type: 'query.result.updated',
      id: 'visible',
      result: 2,
    })
  );
  prior({ type: 'query.result.updated', id: 'visible', result: 1 });
  expect(publish).toHaveBeenCalledTimes(1);
});

it('leaves a slow reader alone while the database lock is held', async () => {
  vi.useFakeTimers();
  const { bridge, workers, notify } = setup();
  const locks = vi.fn(async () => ({
    held: [{ name: 'colanode' }],
    pending: [],
  }));
  vi.stubGlobal('navigator', { locks: { query: locks } });
  await bridge.connect();

  const read = bridge.call(() => new Promise(() => {}));
  const rejected = expect(read).rejects.toThrow(
    'local database did not respond'
  );
  await vi.advanceTimersByTimeAsync(30_000);
  await rejected;
  expect(locks).toHaveBeenCalledTimes(1);
  expect(workers).toHaveLength(1);
  expect(workers[0]!.terminate).not.toHaveBeenCalled();
  expect(notify).toHaveBeenLastCalledWith('failed');
  await expect(bridge.retry()).resolves.toBe('success');
  expect(notify).toHaveBeenLastCalledWith('ready');
  expect(workers).toHaveLength(1);
});

it('registers new subscriptions once and skips cancellations during recovery', async () => {
  const { bridge, workers, publish } = setup();
  const input = { type: 'workspace.list' } as const;
  await bridge.subscribe('restored', input);
  workers[0]!.dispatchEvent(new Event('error'));

  const opened = bridge.subscribe('opened', input);
  const cancelled = expect(
    bridge.subscribe('cancelled', input)
  ).rejects.toThrow('The local subscription was cancelled.');
  await bridge.unsubscribe('cancelled');
  await Promise.all([opened, cancelled]);

  expect(workers[1]!.api.executeQueryAndSubscribe.mock.calls).toEqual([
    ['restored', input],
    ['opened', input],
  ]);
  expect(publish.mock.calls).toEqual([
    [{ type: 'query.result.updated', id: 'restored', result: 2 }],
  ]);
});

it('does not enter failed read recovery or replace the worker for an unknown write result', async () => {
  vi.useFakeTimers();
  const { bridge, workers, notify } = setup();
  vi.stubGlobal('navigator', {
    locks: {
      query: async () => ({ held: [{ name: 'colanode' }], pending: [] }),
    },
  });
  await bridge.connect();
  const write = expect(
    bridge.call(() => new Promise(() => {}), true)
  ).rejects.toThrow('unknown');
  await vi.advanceTimersByTimeAsync(30_000);
  await write;
  expect(notify).toHaveBeenLastCalledWith('ready');
  expect(workers[0]!.terminate).not.toHaveBeenCalled();
});
