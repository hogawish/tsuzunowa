import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { ColanodeWorkerApi } from '@colanode/web/lib/types';

const mocks = vi.hoisted(() => ({
  expose: vi.fn(),
  initialize: vi.fn(),
  executeQuery: vi.fn(),
  executeMutation: vi.fn(),
  executeQueryAndSubscribe: vi.fn(),
  unsubscribeQuery: vi.fn(),
  subscribe: vi.fn(),
}));

vi.mock('comlink', () => ({ expose: mocks.expose }));
vi.mock('@colanode/client/lib', () => ({
  eventBus: { subscribe: mocks.subscribe, publish: vi.fn() },
}));
vi.mock('@colanode/client/services', () => ({
  AppService: class {
    migrate = vi.fn();
    init = mocks.initialize;
    metadata = { set: vi.fn() };
    mediator = {
      executeQuery: mocks.executeQuery,
      executeMutation: mocks.executeMutation,
      executeQueryAndSubscribe: mocks.executeQueryAndSubscribe,
      unsubscribeQuery: mocks.unsubscribeQuery,
    };
  },
}));
vi.mock('@colanode/web/services/bootstrap', () => ({
  WebBootstrapService: {
    create: vi.fn(async () => ({
      needsFreshInstall: false,
      updateVersion: vi.fn(),
    })),
  },
}));
vi.mock('@colanode/web/services/file-system', () => ({
  WebFileSystem: class {},
}));
vi.mock('@colanode/web/services/kysely-service', () => ({
  WebKyselyService: class {},
}));
vi.mock('@colanode/web/services/path-service', () => ({
  WebPathService: class {},
}));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function loadWorker({ supportsDiagnostics = false } = {}) {
  const messages: Array<Record<string, unknown>> = [];
  const publish = vi.fn();
  let receive!: (message: { data: Record<string, unknown> }) => void;
  let takeOwnership!: () => Promise<void>;
  const lockRequests: Array<{ steal: boolean }> = [];
  let receiveDiagnostics:
    | ((event: { data: { type: string } }) => void)
    | undefined;
  vi.stubGlobal('self', {
    location: { hostname: '127.0.0.1' },
    postMessage: publish,
    ...(supportsDiagnostics && {
      addEventListener: (
        _type: string,
        callback: typeof receiveDiagnostics
      ) => {
        receiveDiagnostics = callback;
      },
      removeEventListener: () => {
        receiveDiagnostics = undefined;
      },
    }),
  });
  vi.stubGlobal('navigator', {
    userAgent: 'test',
    locks: {
      request: (
        _name: string,
        options: unknown,
        callback?: () => Promise<void>
      ) => {
        const run = (callback ?? options) as () => Promise<void>;
        const steal =
          callback !== undefined && (options as { steal?: boolean }).steal;
        lockRequests.push({ steal: steal === true });
        takeOwnership = run;
        return new Promise(() => {});
      },
    },
  });
  vi.stubGlobal(
    'BroadcastChannel',
    class {
      set onmessage(callback: typeof receive) {
        receive = callback;
      }
      postMessage(message: Record<string, unknown>) {
        messages.push(message);
      }
    }
  );
  await import('@colanode/web/workers/dedicated');
  const api = mocks.expose.mock.calls[0]![0] as ColanodeWorkerApi;
  return {
    api,
    messages,
    publish,
    receive,
    lockRequests,
    takeOwnership,
    enableDiagnostics: () => {
      receiveDiagnostics?.({ data: { type: 'tsuzunowa:diagnostics-enable' } });
    },
  };
}

it('sends the original startup stage times after diagnostics are enabled', async () => {
  const worker = await loadWorker({ supportsDiagnostics: true });
  const initialized = worker.api.init();
  void worker.takeOwnership();
  await expect(initialized).resolves.toBe('success');
  const enabledAt = performance.timeOrigin + performance.now();
  worker.enableDiagnostics();
  worker.enableDiagnostics();

  const diagnostics = worker.publish.mock.calls.map(([message]) => message);
  expect(diagnostics).toEqual(
    [
      'lock-requested',
      'lock-acquired',
      'bootstrap-start',
      'bootstrap-end',
      'migrate-start',
      'migrate-end',
      'init-start',
      'init-end',
      'ready',
    ].map((stage) => ({
      type: 'tsuzunowa:diagnostics',
      stage,
      at: expect.any(Number),
    }))
  );
  for (const { at } of diagnostics) {
    expect(at).toBeGreaterThanOrEqual(performance.timeOrigin);
    expect(at).toBeLessThanOrEqual(enabledAt);
  }
});

it('does not publish startup diagnostics without an enable message', async () => {
  const worker = await loadWorker({ supportsDiagnostics: true });
  const initialized = worker.api.init();
  void worker.takeOwnership();
  await expect(initialized).resolves.toBe('success');
  expect(worker.publish).not.toHaveBeenCalled();
});

it('settles startup requests and asks the parent to terminate failed ownership', async () => {
  mocks.initialize.mockRejectedValueOnce(
    new Error('Injected initialization error')
  );
  const worker = await loadWorker();
  const startup = expect(worker.api.init()).rejects.toThrow(
    'Could not open the local database'
  );
  void worker.takeOwnership();
  await startup;
  expect(worker.publish).toHaveBeenCalledWith({
    type: 'local_database_worker_failed',
  });
  expect(worker.messages.some(({ type }) => type === 'init_result')).toBe(
    false
  );
});

it('isolates a rejected replay and never retries an ambiguous write during takeover', async () => {
  mocks.executeQuery
    .mockRejectedValueOnce(new Error('Injected replay error'))
    .mockResolvedValue([]);
  const { api, takeOwnership, messages } = await loadWorker();
  const read = expect(
    api.executeQuery({ type: 'workspace.list' })
  ).rejects.toThrow('Injected replay error');
  const write = expect(
    api.executeMutation({
      type: 'server.create',
      url: 'http://localhost/config',
    })
  ).rejects.toThrow('result of this change is unknown');
  void takeOwnership();
  await Promise.all([read, write]);
  expect(
    messages.some(
      ({ type, result }) => type === 'init_result' && result === 'success'
    )
  ).toBe(true);
  expect(mocks.executeMutation).not.toHaveBeenCalled();
  await expect(api.executeQuery({ type: 'workspace.list' })).resolves.toEqual(
    []
  );
});

it('reports a failed forwarded read by ID while continuing to serve valid reads', async () => {
  mocks.executeQuery
    .mockRejectedValueOnce(new Error('Unknown query'))
    .mockResolvedValue([]);
  const { api, takeOwnership, receive, messages } = await loadWorker();
  const init = api.init();
  void takeOwnership();
  await expect(init).resolves.toBe('success');
  receive({
    data: { type: 'query', queryId: 'failed-read', input: { type: 'unknown' } },
  });
  await vi.waitFor(() =>
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'request_error',
        requestId: 'failed-read',
      })
    )
  );
  await expect(api.executeQuery({ type: 'workspace.list' })).resolves.toEqual(
    []
  );
});

it('expires an unanswered read and only replays live reads on a new owner', async () => {
  vi.useFakeTimers();
  const { api, receive, messages } = await loadWorker();
  const expired = expect(
    api.executeQuery({ type: 'workspace.list' })
  ).rejects.toThrow('did not respond');
  await vi.advanceTimersByTimeAsync(25_000);
  await expired;
  const expiredId = messages[0]?.queryId;
  const read = api.executeQuery({ type: 'workspace.list' });
  const liveId = messages.at(-1)?.queryId;
  receive({
    data: { type: 'init_result', leaderId: 'successor', result: 'success' },
  });
  expect(messages.filter(({ queryId }) => queryId === expiredId)).toHaveLength(
    1
  );
  expect(messages.at(-1)).toMatchObject({
    type: 'query',
    leaderId: 'successor',
    queryId: liveId,
  });
  receive({
    data: {
      type: 'query_result',
      leaderId: 'successor',
      queryId: liveId,
      result: [],
    },
  });
  await expect(read).resolves.toEqual([]);
});

const handoffs = (messages: Array<Record<string, unknown>>) =>
  messages.filter((message) => message.type === 'owner.handoff.request');

it('asks a previously known owner to hand off on a read deadline and retains the ordinary lock request', async () => {
  vi.useFakeTimers();
  mocks.executeQuery.mockResolvedValue([]);
  const follower = await loadWorker();
  follower.receive({
    data: { type: 'init_result', leaderId: 'owner', result: 'success' },
  });
  const expired = expect(
    follower.api.executeQuery({ type: 'workspace.list' })
  ).rejects.toThrow('did not respond');
  await vi.advanceTimersByTimeAsync(25_000);
  await expired;
  expect(handoffs(follower.messages)).toEqual([
    {
      type: 'owner.handoff.request',
      leaderId: 'owner',
      requesterId: await follower.api.getWindowId(),
    },
  ]);
  expect(follower.lockRequests).toEqual([{ steal: false }]);
  // Simulate the browser granting the ordinary lock after the old worker
  // has exited. The follower does not open OPFS ahead of that grant.
  expect(mocks.initialize).not.toHaveBeenCalled();
  const init = follower.api.init();
  void follower.takeOwnership();
  await expect(init).resolves.toBe('success');
  await expect(
    follower.api.executeQuery({ type: 'workspace.list' })
  ).resolves.toEqual([]);
});

it('coalesces repeated read timeouts for the same known owner', async () => {
  vi.useFakeTimers();
  const follower = await loadWorker();
  follower.receive({
    data: { type: 'init_result', leaderId: 'owner', result: 'success' },
  });
  for (let i = 0; i < 2; i++) {
    const expired = expect(
      follower.api.executeQuery({ type: 'workspace.list' })
    ).rejects.toThrow('did not respond');
    await vi.advanceTimersByTimeAsync(25_000);
    await expired;
  }
  expect(handoffs(follower.messages)).toHaveLength(1);
  expect(follower.lockRequests).toEqual([{ steal: false }]);
});

it('never requests handoff for an uncertain write result', async () => {
  vi.useFakeTimers();
  const follower = await loadWorker();
  follower.receive({
    data: { type: 'init_result', leaderId: 'owner', result: 'success' },
  });
  const expired = expect(
    follower.api.executeMutation({
      type: 'metadata.update',
      namespace: 'app',
      key: 'dummy',
      value: '1',
    })
  ).rejects.toThrow('unknown');
  await vi.advanceTimersByTimeAsync(25_000);
  await expired;
  expect(handoffs(follower.messages)).toEqual([]);
  expect(follower.lockRequests).toEqual([{ steal: false }]);
});

it('does not ask the new owner to yield because an older owner timed out', async () => {
  vi.useFakeTimers();
  const follower = await loadWorker();
  follower.receive({
    data: { type: 'init_result', leaderId: 'old', result: 'success' },
  });
  const expired = expect(
    follower.api.executeQuery({ type: 'workspace.list' })
  ).rejects.toThrow('did not respond');
  follower.receive({
    data: { type: 'init_result', leaderId: 'new', result: 'success' },
  });
  await vi.advanceTimersByTimeAsync(25_000);
  await expired;
  expect(handoffs(follower.messages)).toEqual([]);
});

it('does not try to replace the initial owner before it has answered', async () => {
  vi.useFakeTimers();
  const follower = await loadWorker();
  const expired = expect(
    follower.api.executeQuery({ type: 'workspace.list' })
  ).rejects.toThrow('did not respond');
  await vi.advanceTimersByTimeAsync(25_000);
  await expired;
  expect(handoffs(follower.messages)).toEqual([]);
  expect(follower.lockRequests).toEqual([{ steal: false }]);
});

it('accepts at most one cooperative handoff from competing tabs and stops accepting work until termination', async () => {
  const owner = await loadWorker();
  const initialized = owner.api.init();
  void owner.takeOwnership();
  await initialized;
  const leaderId = await owner.api.getWindowId();
  owner.receive({
    data: { type: 'owner.handoff.request', leaderId, requesterId: 'follower1' },
  });
  owner.receive({
    data: { type: 'owner.handoff.request', leaderId, requesterId: 'follower2' },
  });
  expect(
    owner.publish.mock.calls.filter(
      ([m]) => m.type === 'local_database_worker_failed'
    )
  ).toHaveLength(1);
  await expect(
    owner.api.executeMutation({
      type: 'metadata.update',
      namespace: 'app',
      key: 'dummy',
      value: '1',
    })
  ).rejects.toThrow('connection changed');
  expect(mocks.executeMutation).not.toHaveBeenCalled();
  expect(owner.lockRequests).toEqual([{ steal: false }]);
});

it('does not relinquish the owner while a remote or local edit is executing', async () => {
  const owner = await loadWorker();
  const initialized = owner.api.init();
  void owner.takeOwnership();
  await initialized;
  const leaderId = await owner.api.getWindowId();
  let finish!: (value: unknown) => void;
  mocks.executeMutation.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const operation = owner.api.executeMutation({
    type: 'metadata.update',
    namespace: 'app',
    key: 'dummy',
    value: '1',
  });
  const request = {
    data: { type: 'owner.handoff.request', leaderId, requesterId: 'follower' },
  };
  owner.receive(request);
  expect(owner.publish).not.toHaveBeenCalled();
  finish({ success: true });
  await operation;
  owner.receive(request);
  expect(
    owner.publish.mock.calls.filter(
      ([m]) => m.type === 'local_database_worker_failed'
    )
  ).toHaveLength(1);
});
