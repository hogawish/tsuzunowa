import { HTTPError } from 'ky';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConnectionWakeMutationHandler } from '@colanode/client/handlers/mutations/accounts/connection-wake';
import { eventBus } from '@colanode/client/lib/event-bus';
import {
  RECONNECT,
  reconnectDelay,
} from '@colanode/client/lib/reconnect-delay';
import { AccountSocket } from '@colanode/client/services/accounts/account-socket';
import type { AppService } from '@colanode/client/services/app-service';

const sockets = vi.hoisted(() => [] as FakeSocket[]);
interface FakeSocket {
  readyState: number;
  onopen?: () => void;
  onerror?: () => void;
  onclose?: (event: { code: number }) => void;
  close: () => void;
}
vi.mock('isomorphic-ws', () => ({
  default: class {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    constructor() {
      sockets.push(this);
    }
    close() {
      this.readyState = 3;
    }
  },
}));

const accept = () => {
  const socket = sockets.at(-1)!;
  socket.readyState = 1;
  socket.onopen?.();
  return socket;
};
const drop = (socket: FakeSocket, code = 1006) => {
  socket.readyState = 3;
  socket.onerror?.();
  socket.onclose?.({ code });
};
const answer = (status: number, headers?: Record<string, string>) =>
  new HTTPError(
    new Response('{}', { status, headers }),
    new Request('https://server.example.test'),
    {} as never
  );
const unreachable = () => new TypeError('Failed to fetch');

const create = (server: Record<string, unknown> = {}) => {
  const ask = vi.fn(async () => ({ id: 'ticket' }));
  const account = {
    id: 'account',
    token: 'token',
    server: {
      isAvailable: true,
      isRefused: false,
      retryAt: 0,
      socketBaseUrl: 'wss://server.example.test',
      sync: vi.fn(async () => true),
      ...server,
    },
    client: { post: () => ({ json: ask }) },
    requireReauthentication: vi.fn(),
    keepConnectionWait: vi.fn(async () => {}),
  };
  return { ask, account, socket: new AccountSocket(account as never) };
};
const flush = () => vi.advanceTimersByTimeAsync(0);
const connected = async (server?: Record<string, unknown>) => {
  const made = create(server);
  made.socket.checkConnection();
  await flush();
  const first = accept();
  await vi.advanceTimersByTimeAsync(RECONNECT.stable);
  made.ask.mockClear();
  return { ...made, first };
};

beforeEach(() => {
  vi.useFakeTimers();
  sockets.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the wait before the next try', () => {
  it('grows up to the maximum and is different for each client', () => {
    for (let failures = 1; failures < 60; failures++) {
      const longest = Math.min(2_000 * 2 ** (failures - 1), RECONNECT.max);
      const waits = Array.from({ length: 200 }, () => reconnectDelay(failures));
      expect(Math.max(...waits)).toBeLessThanOrEqual(longest);
      expect(Math.min(...waits)).toBeGreaterThanOrEqual(longest / 2);
      expect(new Set(waits).size).toBeGreaterThan(190);
    }
    const first = Array.from({ length: 200 }, () => reconnectDelay(0));
    expect(Math.min(...first)).toBeGreaterThanOrEqual(RECONNECT.first[0]);
    expect(Math.max(...first)).toBeLessThanOrEqual(RECONNECT.first[1]);
  });
});

describe('a lost connection', () => {
  it('is opened again without waiting for the regular check', async () => {
    const { ask, socket, first } = await connected();
    drop(first);
    expect(ask).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(RECONNECT.first[1]);
    expect(ask).toHaveBeenCalledOnce();
    accept();
    expect(socket.isConnected()).toBe(true);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(ask).toHaveBeenCalledOnce();
  });

  it('is back within the maximum wait after a long outage', async () => {
    const sync = vi.fn(async () => false);
    const { ask, account, socket, first } = await connected({ sync });
    account.server.isAvailable = false;
    drop(first);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    // Not more than twice a minute and a few at the start, for each client.
    expect(sync.mock.calls.length).toBeGreaterThan(30);
    expect(sync.mock.calls.length).toBeLessThan(70);
    expect(sync).toHaveBeenLastCalledWith({ retry: 0 });
    expect(ask).not.toHaveBeenCalled();

    sync.mockImplementation(async () => {
      account.server.isAvailable = true;
      return true;
    });
    const from = Date.now();
    while (sockets.length === 1) await vi.advanceTimersByTimeAsync(100);
    expect(Date.now() - from).toBeLessThanOrEqual(RECONNECT.max);
    expect(ask).toHaveBeenCalledOnce();
    accept();
    expect(socket.isConnected()).toBe(true);
  });

  it('does not wait for minutes when only the connection was refused', async () => {
    const { first, socket } = await connected();
    drop(first);
    for (let i = 0; i < 40; i++) {
      const count = sockets.length;
      await vi.advanceTimersByTimeAsync(RECONNECT.max);
      expect(sockets.length).toBeGreaterThan(count);
      if (sockets.at(-1)!.readyState === 0) drop(sockets.at(-1)!);
    }
    await vi.advanceTimersByTimeAsync(RECONNECT.max);
    accept();
    expect(socket.isConnected()).toBe(true);
  });

  it('slows down when each connection ends at once', async () => {
    const { ask, first } = await connected();
    drop(first);
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
      await vi.advanceTimersByTimeAsync(100);
      if (sockets.at(-1)!.readyState === 0) drop(accept());
    }
    expect(ask.mock.calls.length).toBeLessThan(9);
  });

  it('gives up on a connection that does not open', async () => {
    const { ask, first } = await connected();
    drop(first);
    await vi.advanceTimersByTimeAsync(RECONNECT.first[1]);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(RECONNECT.open + 2_000);
    expect(sockets[1]!.readyState).toBe(3);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('waits as long as the server asks for', async () => {
    const { ask, socket, first } = await connected();
    ask.mockRejectedValueOnce(answer(429, { 'retry-after': '40' }));
    drop(first);
    await vi.advanceTimersByTimeAsync(RECONNECT.first[1]);
    expect(ask).toHaveBeenCalledOnce();

    // Neither a sign nor the regular check goes around it.
    for (let second = 0; second < 36; second++) {
      socket.wake('edit');
      socket.wake('shown');
      socket.wake('online');
      socket.checkConnection();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(ask).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('spreads the clients that the server sent away together', async () => {
    const at: number[] = [];
    for (let i = 0; i < 20; i++) {
      const { ask, first } = await connected();
      ask.mockRejectedValueOnce(answer(503, { 'retry-after': '10' }));
      drop(first);
      while (!ask.mock.calls.length) await vi.advanceTimersByTimeAsync(10);
      const from = Date.now();
      while (ask.mock.calls.length < 2) await vi.advanceTimersByTimeAsync(10);
      at.push(Date.now() - from);
    }
    expect(Math.min(...at)).toBeGreaterThanOrEqual(10_000);
    expect(Math.max(...at) - Math.min(...at)).toBeGreaterThan(500);
  });

  it('is left alone when the server is not used from this address', async () => {
    const { ask, account, socket, first } = await connected();
    account.server.isRefused = true;
    account.server.isAvailable = false;
    account.server.sync.mockResolvedValue(false);
    drop(first, 4003);
    await vi.advanceTimersByTimeAsync(300_000);
    socket.wake('edit');
    await vi.advanceTimersByTimeAsync(300_000);
    expect(account.server.sync).toHaveBeenCalledOnce();
    // The person may have changed the network.
    socket.wake('shown');
    await flush();
    expect(account.server.sync).toHaveBeenCalledTimes(2);
    expect(ask).not.toHaveBeenCalled();
  });

  it('stays closed after signing out, also when a try was under way', async () => {
    const { ask, account, socket, first } = await connected();
    let fail!: (error: Error) => void;
    ask.mockImplementationOnce(() => new Promise((_, no) => (fail = no)));
    drop(first);
    await vi.advanceTimersByTimeAsync(RECONNECT.first[1]);
    socket.close();
    account.token = '';
    fail(unreachable());
    await vi.advanceTimersByTimeAsync(600_000);
    expect(ask).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(1);
  });

  it('can be opened at once while an older try is still under way', async () => {
    const { ask, socket, first } = await connected();
    ask.mockImplementationOnce(() => new Promise(() => undefined));
    drop(first);
    await vi.advanceTimersByTimeAsync(RECONNECT.first[1]);
    socket.reconnect();
    await flush();
    accept();
    expect(socket.isConnected()).toBe(true);
    expect(sockets).toHaveLength(2);
  });
});

describe('a sign that somebody needs the connection', () => {
  const waiting = async () => {
    const made = await connected();
    made.ask.mockRejectedValue(unreachable());
    drop(made.first);
    await vi.advanceTimersByTimeAsync(120_000);
    // Right after a try, when the next one is far away.
    const count = made.ask.mock.calls.length;
    while (made.ask.mock.calls.length === count)
      await vi.advanceTimersByTimeAsync(100);
    made.ask.mockClear();
    made.ask.mockResolvedValue({ id: 'ticket' });
    return made;
  };

  it.each(['edit', 'shown'] as const)('%s: tries soon', async (reason) => {
    const { ask, socket } = await waiting();
    for (let i = 0; i < 20; i++) socket.wake(reason);
    await vi.advanceTimersByTimeAsync(RECONNECT.gap);
    expect(ask).toHaveBeenCalledOnce();
  });

  it('online: tries within a second', async () => {
    const { ask, socket } = await waiting();
    socket.wake('online');
    socket.wake('online');
    await vi.advanceTimersByTimeAsync(RECONNECT.online);
    expect(ask).toHaveBeenCalledOnce();
    accept();
    // Another tab reports the same.
    socket.wake('online');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ask).toHaveBeenCalledOnce();
  });

  it('typing does not ask an unreachable server more often than allowed', async () => {
    const { ask, socket } = await waiting();
    ask.mockRejectedValue(unreachable());
    for (let i = 0; i < 120; i++) {
      socket.wake('edit');
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(ask.mock.calls.length).toBeLessThanOrEqual(13);
  });

  it('leaves a working connection alone', async () => {
    const { ask, socket, first } = await connected();
    socket.wake('edit');
    socket.wake('shown');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ask).not.toHaveBeenCalled();
    expect(first.readyState).toBe(1);
  });

  it('replaces a connection that may have died with the network', async () => {
    const { ask, socket, first } = await connected();
    const events: string[] = [];
    const subscription = eventBus.subscribe(({ type }) => events.push(type));
    socket.wake('online');
    expect(first.readyState).toBe(3);
    await vi.advanceTimersByTimeAsync(RECONNECT.online);
    expect(ask).toHaveBeenCalledOnce();
    accept();
    expect(events).toEqual([
      'account.connection.closed',
      'account.connection.opened',
    ]);
    eventBus.unsubscribe(subscription);
  });

  it('reaches every account of the app', async () => {
    const wakes = [vi.fn(), vi.fn()];
    const app = {
      getAccounts: () => wakes.map((wake) => ({ socket: { wake } })),
    } as unknown as AppService;
    await new ConnectionWakeMutationHandler(app).handleMutation({
      type: 'connection.wake',
      reason: 'shown',
    });
    for (const wake of wakes) expect(wake).toHaveBeenCalledWith('shown');
  });
});
