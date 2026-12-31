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
  readFinished: vi.fn(),
}));

vi.mock('comlink', () => ({ expose: mocks.expose }));
vi.mock('@colanode/client/lib', () => ({
  eventBus: { subscribe: mocks.subscribe, publish: vi.fn() },
}));
vi.mock('@colanode/client/lib/finished-changes', () => ({
  announceChange: async () => {},
  forgetFinishedChanges: async () => {},
  noteFinishedChange: async () => {},
  readFinishedChange: mocks.readFinished,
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
    ((event: { data: { type: string } }) => void) | undefined;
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

const change = {
  type: 'server.create',
  url: 'http://localhost/config',
} as const;

const sentChanges = (messages: Array<Record<string, unknown>>) =>
  messages.filter(({ type }) => type === 'mutation');

const followLeader = async () => {
  const worker = await loadWorker();
  const init = worker.api.init();
  worker.receive({
    data: { type: 'init_result', leaderId: 'first', result: 'success' },
  });
  await init;
  return worker;
};

it('keeps a change made between two owners and gives it to the next, once', async () => {
  const { api, receive, messages } = await followLeader();
  receive({ data: { type: 'window.closed', windowId: 'first' } });
  const writing = api.executeMutation(change);
  expect(sentChanges(messages)).toEqual([]);

  const next = { type: 'init_result', leaderId: 'second', result: 'success' };
  receive({ data: next });
  receive({ data: next });
  const [sent, ...more] = sentChanges(messages);
  expect(sent).toMatchObject({ leaderId: 'second', input: change });
  expect(more).toEqual([]);
  receive({
    data: {
      type: 'mutation_result',
      leaderId: 'second',
      mutationId: sent!.mutationId,
      result: { success: true, output: null },
    },
  });
  await expect(writing).resolves.toEqual({ success: true, output: null });
});

it('makes a change made between two owners when it is the next itself', async () => {
  const output = { success: true, output: null };
  mocks.executeMutation.mockResolvedValue(output);
  const { api, receive, messages, takeOwnership } = await followLeader();
  receive({ data: { type: 'window.closed', windowId: 'first' } });
  const writing = api.executeMutation(change);
  void takeOwnership();
  await expect(writing).resolves.toEqual(output);
  expect(mocks.executeMutation).toHaveBeenCalledExactlyOnceWith(change);
  expect(sentChanges(messages)).toEqual([]);
});

it.each(['window.closed', 'init_result'])(
  'says soon that a change is uncertain when its owner went away (%s)',
  async (type) => {
    const { api, receive, messages } = await followLeader();
    const writing = expect(api.executeMutation(change)).rejects.toThrow(
      'result of this change is unknown'
    );
    // Another tab that closes has nothing to do with it.
    receive({ data: { type: 'window.closed', windowId: 'other' } });
    expect(sentChanges(messages)).toHaveLength(1);
    receive({
      data:
        type === 'window.closed'
          ? { type, windowId: 'first' }
          : { type, leaderId: 'second', result: 'success' },
    });
    await writing;
    expect(sentChanges(messages)).toHaveLength(1);
  }
);

it.each([true, false])(
  'takes the last answer of an owner that went away (next is there: %s)',
  async (isNextThere) => {
    const { api, receive, messages } = await followLeader();
    const writing = api.executeMutation(change);
    receive({ data: { type: 'window.closed', windowId: 'first' } });
    if (isNextThere)
      receive({
        data: { type: 'init_result', leaderId: 'second', result: 'success' },
      });
    receive({
      data: {
        type: 'mutation_result',
        leaderId: 'first',
        mutationId: sentChanges(messages)[0]!.mutationId,
        result: { success: true, output: null },
      },
    });
    await expect(writing).resolves.toEqual({ success: true, output: null });
    expect(sentChanges(messages)).toHaveLength(1);
  }
);

it('passes on what changes while it opens the database', async () => {
  const { messages, takeOwnership } = await loadWorker();
  mocks.initialize.mockImplementation(async () => {
    for (const [notify] of mocks.subscribe.mock.calls)
      notify({ type: 'node.updated' });
  });
  void takeOwnership();
  await vi.waitFor(() =>
    expect(messages).toContainEqual(
      expect.objectContaining({ type: 'init_result', result: 'success' })
    )
  );
  expect(messages).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: { type: 'node.updated' },
    })
  );
});

const reaction = {
  type: 'node.reaction.create',
  userId: 'me',
  nodeId: 'message',
  reaction: 'like',
} as const;

it('gives a change to the next owner when the first did not answer', async () => {
  const { api, receive, messages } = await followLeader();
  const writing = api.executeMutation(reaction);
  receive({ data: { type: 'window.closed', windowId: 'first' } });
  expect(sentChanges(messages)).toHaveLength(1);
  receive({
    data: { type: 'init_result', leaderId: 'second', result: 'success' },
  });
  const [first, again] = sentChanges(messages);
  expect(again).toEqual({ ...first, leaderId: 'second', repeated: true });
  receive({
    data: {
      type: 'mutation_result',
      leaderId: 'second',
      mutationId: again!.mutationId,
      result: { success: true, output: null },
    },
  });
  await expect(writing).resolves.toEqual({ success: true, output: null });
});

const own = async () => {
  const worker = await loadWorker();
  const init = worker.api.init();
  void worker.takeOwnership();
  await init;
  return worker;
};

it('makes a change once when it is asked for again', async () => {
  const output = { success: true, output: null };
  mocks.executeMutation.mockResolvedValue(output);
  const { api } = await own();
  const first = api.executeMutation(reaction, { id: 'one' });
  const again = api.executeMutation(reaction, { id: 'one', repeated: true });
  await expect(Promise.all([first, again])).resolves.toEqual([output, output]);
  await api.executeMutation(reaction, { id: 'one', repeated: true });
  expect(mocks.executeMutation).toHaveBeenCalledOnce();
  await api.executeMutation(reaction, { id: 'two' });
  expect(mocks.executeMutation).toHaveBeenCalledTimes(2);
});

it('takes the answer that an earlier owner left behind', async () => {
  const output = { success: true, output: null };
  mocks.readFinished.mockResolvedValue(output);
  const { api } = await own();
  const request = { id: 'one', repeated: true };
  await expect(api.executeMutation(reaction, request)).resolves.toBe(output);
  expect(mocks.executeMutation).not.toHaveBeenCalled();
});

it('does not ask the server again for what it may have done', async () => {
  const { api } = await own();
  await expect(
    api.executeMutation(change, { id: 'one', repeated: true })
  ).rejects.toThrow('result of this change is unknown');
  expect(mocks.executeMutation).not.toHaveBeenCalled();
});

const page = (name: string) =>
  ({ type: 'page', name, parentId: 'space' }) as const;
const rename = {
  type: 'node.update',
  userId: 'me',
  nodeId: 'page',
  before: page('Old'),
  attributes: page('New'),
} as const;
const askedAt = '2026-12-01T00:00:00.000Z';

it('leaves what somebody else changed since a change was first asked for', async () => {
  mocks.executeMutation.mockRejectedValue(new Error('stopped'));
  const { api } = await own();
  const ask = (id: string, input: Parameters<typeof api.executeMutation>[0]) =>
    api
      .executeMutation(input, { id, repeated: id !== 'first', askedAt })
      .catch(() => {});
  await ask('first', rename);
  await ask('again', rename);
  const later = '2026-12-02T00:00:00.000Z';
  await ask('noted', { ...rename, unlessChangedSince: later });
  // Without what it was before, nothing could be compared.
  const { before: _, ...blind } = rename;
  await ask('blind', blind);
  expect(mocks.executeMutation.mock.calls.map(([input]) => input)).toEqual([
    rename,
    { ...rename, unlessChangedSince: askedAt },
    { ...rename, unlessChangedSince: later },
    blind,
  ]);
});

it('tells the next owner when a change was first asked for', async () => {
  const { api, receive, messages } = await followLeader();
  void api.executeMutation(rename, { id: 'one', askedAt });
  for (const [last, next] of [
    ['first', 'second'],
    ['second', 'third'],
  ] as const) {
    receive({ data: { type: 'window.closed', windowId: last } });
    receive({
      data: { type: 'init_result', leaderId: next, result: 'success' },
    });
  }
  expect(sentChanges(messages)).toMatchObject([
    { leaderId: 'first', askedAt },
    { leaderId: 'second', askedAt, repeated: true },
    { leaderId: 'third', askedAt, repeated: true },
  ]);
});

it('knows when a change was first asked for when it is the next owner', async () => {
  const output = { success: true, output: null };
  mocks.executeMutation.mockResolvedValue(output);
  const { api, receive, takeOwnership } = await followLeader();
  const changed = api.executeMutation(rename, { id: 'one', askedAt });
  receive({ data: { type: 'window.closed', windowId: 'first' } });
  void takeOwnership();
  await expect(changed).resolves.toBe(output);
  expect(mocks.executeMutation).toHaveBeenCalledExactlyOnceWith({
    ...rename,
    unlessChangedSince: askedAt,
  });
});
