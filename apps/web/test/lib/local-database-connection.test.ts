import { afterEach, expect, it, vi } from 'vitest';

import type { MutationInput } from '@colanode/client/mutations';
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

/** Channels between tabs, which keep what a frozen page has not been given. */
const stubChannels = () => {
  const open = new Set<{ onmessage?: (event: { data: unknown }) => void }>();
  const sent: unknown[] = [];
  vi.stubGlobal(
    'BroadcastChannel',
    class {
      onmessage?: (event: { data: unknown }) => void;
      constructor() {
        open.add(this);
      }
      postMessage(message: unknown) {
        sent.push(message);
      }
      close() {
        open.delete(this);
      }
    }
  );
  return {
    sent,
    receive: (data: unknown) => {
      for (const channel of open) channel.onmessage?.({ data });
    },
  };
};

it('lets go of the database while frozen and opens it again afterwards', async () => {
  const { bridge, workers, publish, notify } = setup();
  const channels = stubChannels();
  await bridge.connect();
  await bridge.subscribe('visible', { type: 'workspace.list' });
  notify.mockClear();

  bridge.suspend();
  expect(workers[0]!.terminate).toHaveBeenCalledOnce();
  expect(channels.sent).toEqual([
    expect.objectContaining({ type: 'window.closed' }),
  ]);
  // Whatever still runs before the page stops must not ask for the lock.
  const read = bridge.call(async () => 'read');
  const write = bridge.call(async () => 'written', true);
  bridge.suspend();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(workers).toHaveLength(1);

  const event = { type: 'node.updated' };
  channels.receive({ type: 'event', windowId: 'another', event });
  bridge.resume();
  bridge.resume();
  await expect(Promise.all([read, write])).resolves.toEqual([
    'read',
    'written',
  ]);
  expect(workers).toHaveLength(2);
  expect(publish).toHaveBeenCalledWith(event);
  await vi.waitFor(() =>
    expect(publish).toHaveBeenCalledWith({
      type: 'query.result.updated',
      id: 'visible',
      result: 2,
    })
  );
  // It took a moment, so nothing was said about it.
  expect(notify.mock.calls).toEqual([['ready']]);
  // The worker tells about events again.
  publish.mockClear();
  channels.receive({ type: 'event', windowId: 'another', event });
  expect(publish).not.toHaveBeenCalled();
});

it('repeats a read that freezing cut off, but not just any write', async () => {
  const { bridge } = setup();
  await bridge.connect();
  const never = () => new Promise<string>(() => {});
  const read = vi.fn(async () => 'read').mockImplementationOnce(never);
  const write = vi.fn(async () => 'written').mockImplementationOnce(never);
  const reading = bridge.call(read);
  const writing = expect(bridge.call(write, true)).rejects.toThrow(
    'result of this change is unknown'
  );
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  bridge.suspend();
  await writing;
  bridge.resume();
  await expect(reading).resolves.toBe('read');
  expect(read).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenCalledOnce();
});

it('does not ask for the lock when frozen while it opens the database', async () => {
  const { bridge, workers } = setup();
  const opening = bridge.connect();
  bridge.suspend();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(workers.length).toBeLessThanOrEqual(1);
  for (const worker of workers) expect(worker.terminate).toHaveBeenCalled();
  bridge.resume();
  await expect(opening).resolves.toBe('success');
  expect(workers.at(-1)!.terminate).not.toHaveBeenCalled();
});

it('says that it is reconnecting when coming back takes long', async () => {
  vi.useFakeTimers();
  const { bridge, workers, notify } = setup();
  await bridge.connect();
  bridge.suspend();
  notify.mockClear();
  const init = vi
    .spyOn(LocalDatabaseConnection.prototype as never, 'request')
    .mockImplementationOnce((() => new Promise(() => {})) as never);
  bridge.resume();
  await vi.advanceTimersByTimeAsync(2_900);
  expect(workers).toHaveLength(2);
  expect(notify).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(notify.mock.calls).toEqual([['connecting']]);
  init.mockRestore();
});

const cutOff = async (input: MutationInput) => {
  const { bridge, workers } = setup();
  await bridge.connect();
  const changing = bridge.change(input);
  const asked = workers[0]!.api.executeMutation;
  await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
  bridge.suspend();
  const answers = async () => ({ success: true, output: null });
  bridge.resume();
  await vi.waitFor(() => expect(workers).toHaveLength(2));
  workers[1]!.api.executeMutation.mockImplementation(answers);
  return { changing, asked, askedAgain: workers[1]!.api.executeMutation };
};

it('asks again for a change that freezing cut off, as the same one', async () => {
  const { changing, asked, askedAgain } = await cutOff({
    type: 'file.create',
    userId: 'me',
    parentId: 'page',
    tempFileId: 'temp',
  });
  await expect(changing).resolves.toEqual({ success: true, output: null });
  const [input, request] = asked.mock.calls[0] as unknown[];
  // It names the file, so there cannot be two.
  expect(input).toMatchObject({ fileId: expect.any(String) });
  expect(request).toEqual({
    id: expect.any(String),
    repeated: false,
    askedAt: expect.any(String),
  });
  expect(askedAgain).toHaveBeenCalledExactlyOnceWith(input, {
    ...(request as object),
    repeated: true,
  });
});

it('writes the same temporary file again after freezing', async () => {
  const { bridge, workers } = setup();
  await bridge.connect();
  const save = vi.fn(() => new Promise(() => {}));
  Object.assign(workers[0]!.api, { saveTempFile: save });
  const file = new File(['text'], 'a.txt');
  const saving = bridge.saveTempFile(file);
  await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
  const again = vi.fn(async () => ({ id: 'saved' }));
  bridge.suspend();
  bridge.resume();
  await vi.waitFor(() => expect(workers).toHaveLength(2));
  Object.assign(workers[1]!.api, { saveTempFile: again });
  await expect(saving).resolves.toEqual({ id: 'saved' });
  expect(again.mock.calls[0]).toEqual(save.mock.calls[0]);
});

const like: MutationInput = {
  type: 'node.reaction.create',
  userId: 'me',
  nodeId: 'message',
  reaction: 'like',
};

it('asks again when the worker stopped before it answered', async () => {
  const { bridge, workers } = setup();
  await bridge.connect();
  const asked = workers[0]!.api.executeMutation;
  const changing = bridge.change(like);
  await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
  workers[0]!.dispatchEvent(new Event('error'));
  await vi.waitFor(() => expect(workers).toHaveLength(2));
  const askedAgain = workers[1]!.api.executeMutation;
  askedAgain.mockImplementation(async () => ({ success: true, output: null }));
  await expect(changing).resolves.toEqual({ success: true, output: null });
  const [input, request] = asked.mock.calls[0] as unknown[];
  expect(askedAgain).toHaveBeenCalledExactlyOnceWith(input, {
    ...(request as object),
    repeated: true,
  });
});

it('gives up on a change that is never answered', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('navigator', {
    locks: { query: async () => ({ held: [{ name: 'colanode' }] }) },
  });
  const { bridge, workers } = setup();
  await bridge.connect();
  const asked = workers[0]!.api.executeMutation;
  const failed = expect(bridge.change(like)).rejects.toThrow('unknown');
  await vi.advanceTimersByTimeAsync(5 * 30_000);
  await failed;
  expect(asked).toHaveBeenCalledTimes(5);
  const ids = asked.mock.calls.map(
    (call) => (call as unknown as [unknown, { id: string }])[1].id
  );
  expect(new Set(ids).size).toBe(1);
});
