import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import ky from 'ky';
import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountService } from './account-service';
import { AccountSessions } from './account-sessions';
import { appDatabaseMigrations } from '../../databases/app/migrations';
import type { AppDatabaseSchema } from '../../databases/app/schema';
import { AccountLogoutMutationHandler } from '../../handlers/mutations/accounts/account-logout';
import { ConnectionWakeMutationHandler } from '../../handlers/mutations/accounts/connection-wake';
import { IpRestrictionFinishMutationHandler } from '../../handlers/mutations/accounts/ip-restriction';
import { ServerSyncJobHandler } from '../../jobs/server-sync';
import { eventBus } from '../../lib/event-bus';
import { mapAccount } from '../../lib/mappers';
import { RECONNECT } from '../../lib/reconnect-delay';
import { keepRetryTime, readRetryTime } from '../../lib/retry-times';
import { AppService } from '../app-service';
import { ServerService } from '../server-service';

const sockets = vi.hoisted(() => [] as FakeSocket[]);
interface FakeSocket {
  readyState: number;
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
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

const json = (value: object, status = 200, headers = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
const config = { name: 'Test', avatar: '', version: 'local', sha: 'test' };
const busy = (wait: string, status = 503) =>
  json({}, status, { 'retry-after': wait });
/** Longer than any random part that is added to a wait. */
const spread = RECONNECT.first[1] + RECONNECT.online + 100;
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** What the server answers, and what it was asked. */
const answers = {
  config: () => json(config) as Response | Promise<Response>,
  sockets: () => json({ id: 'ticket' }) as Response | Promise<Response>,
};
const asked = { config: 0, sockets: 0 };
let database: Kysely<AppDatabaseSchema>;
let closeTab = () => {};

/** The tab that holds the connection. The database outlives it. */
const openTab = async () => {
  const jobs = {
    upsertJobSchedule: vi.fn(async () => {}),
    removeJobSchedule: vi.fn(async () => {}),
    triggerJobSchedule: vi.fn(async () => {}),
    addJob: vi.fn(async () => {}),
  };
  const accounts = new Map<string, AccountService>();
  const app = Object.create(AppService.prototype) as AppService;
  Object.assign(app, {
    database,
    jobs,
    accounts,
    workspaces: new Map(),
    accountSessions: new AccountSessions(),
    client: ky.create({ retry: 0 }),
  });
  const server = new ServerService(
    app,
    await database.selectFrom('servers').selectAll().executeTakeFirstOrThrow()
  );
  await server.init();
  const account = new AccountService(
    mapAccount(
      await database
        .selectFrom('accounts')
        .selectAll()
        .executeTakeFirstOrThrow()
    ),
    server,
    app
  );
  await account.init();
  accounts.set(account.id, account);
  await later(50);
  const subscription = eventBus.subscribe((event) => {
    if (event.type === 'account.deleted') accounts.delete(event.account.id);
  });
  closeTab = () => {
    eventBus.unsubscribe(subscription);
    account.dispose();
  };
  const wake = new ConnectionWakeMutationHandler(app);
  return {
    app,
    jobs,
    server,
    account,
    /** Every sign that a second tab can give as well, twice a second. */
    async signs(ms: number) {
      for (let at = 0; at < ms; at += 500) {
        for (const reason of ['online', 'shown'] as const)
          await wake.handleMutation({ type: 'connection.wake', reason });
        account.socket.wake('edit');
        void server.sync();
        account.socket.checkConnection();
        await later(500);
      }
    },
  };
};
const accept = () => {
  const socket = sockets.at(-1)!;
  socket.readyState = 1;
  socket.onopen?.();
};
const drop = () => {
  const socket = sockets.at(-1)!;
  socket.readyState = 3;
  socket.onclose?.({ code: 1006 });
};
const openSockets = () =>
  sockets.filter(({ readyState }) => readyState < 2).length;
const reset = () => Object.assign(asked, { config: 0, sockets: 0 });

/** Connected for a while, then cut off from a server that cannot be reached. */
const cutOff = async () => {
  const tab = await openTab();
  accept();
  await later(RECONNECT.stable);
  answers.config = () => Promise.reject(new TypeError('Failed to fetch'));
  await tab.server.sync({ retry: 0 });
  reset();
  return tab;
};

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date('2026-12-01T00:00:00.000Z') });
  sockets.length = 0;
  reset();
  answers.config = () => json(config);
  answers.sockets = () => json({ id: 'ticket' });
  vi.stubGlobal('fetch', async (request: Request | URL | string) => {
    const url = request instanceof Request ? request.url : String(request);
    const kind = url.endsWith('/v1/sockets') ? 'sockets' : 'config';
    asked[kind] += 1;
    return answers[kind]();
  });
  const sqlite = new DatabaseSync(':memory:');
  database = new Kysely<AppDatabaseSchema>({
    dialect: new SqliteDialect({
      database: {
        prepare(sql) {
          const statement = sqlite.prepare(sql);
          return {
            reader: statement.columns().length > 0,
            run: (values) => statement.run(...(values as SQLInputValue[])),
            all: (values) => statement.all(...(values as SQLInputValue[])),
            iterate: (values) =>
              statement.iterate(...(values as SQLInputValue[])),
          };
        },
        close: () => sqlite.close(),
      },
    }),
  });
  const { error } = await new Migrator({
    db: database,
    provider: { getMigrations: async () => appDatabaseMigrations },
  }).migrateToLatest();
  if (error) throw error;
  const created_at = new Date().toISOString();
  await database
    .insertInto('servers')
    .values({
      domain: 'server.example.test',
      name: 'Test',
      avatar: '',
      attributes: '{}',
      version: 'local',
      created_at,
      synced_at: null,
    })
    .execute();
  await database
    .insertInto('accounts')
    .values({
      id: 'account',
      server: 'server.example.test',
      name: 'Test',
      email: 'test@example.invalid',
      avatar: null,
      token: 'token',
      device_id: 'device',
      created_at,
      updated_at: null,
      synced_at: null,
    })
    .execute();
});

afterEach(async () => {
  closeTab();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await database.destroy();
});

describe('a server that asks to be left alone', () => {
  it.each([
    ['503, in seconds', () => busy('60')],
    ['429, in seconds', () => busy('60', 429)],
    ['503, as a date', () => busy(new Date(Date.now() + 60_000).toUTCString())],
  ])('is not asked for its settings: %s', async (_, answer) => {
    const { signs } = await cutOff();
    answers.config = answer;
    drop();
    await later(RECONNECT.first[1]);
    expect(asked).toEqual({ config: 1, sockets: 0 });

    answers.config = () => json(config);
    await signs(56_000);
    expect(asked).toEqual({ config: 1, sockets: 0 });

    // It comes back by itself, once.
    await later(4_000 + spread);
    expect(asked).toEqual({ config: 2, sockets: 1 });
    accept();
    await signs(20_000);
    expect(openSockets()).toBe(1);
  });

  it('is left alone by the regular check as well', async () => {
    const { server } = await cutOff();
    answers.config = () => busy('60');
    // Without an own retry, which would wait on behalf of this one alone.
    expect(await server.sync()).toBe(false);
    await later(55_000);
    expect(await server.sync()).toBe(false);
    expect(asked.config).toBe(1);
  });

  it('is left alone when a session ends, and shows the ways to sign in later', async () => {
    const { account, jobs, server } = await openTab();
    accept();
    const read = new ServerSyncJobHandler({
      getServer: () => server,
      getAccounts: () => [account],
    } as unknown as AppService);
    // What the schedule does when it is triggered, and once a minute.
    const check = async () => {
      await read.handleJob({ type: 'server.sync', server: server.domain });
    };
    jobs.triggerJobSchedule.mockImplementation(async (id?: string) => {
      if (id === server.syncScheduleId) await check();
    });
    answers.config = () => busy('60');
    expect(await server.sync()).toBe(false);
    reset();

    const provider = {
      name: 'Example',
      startUrl: 'https://example.test/start',
    };
    answers.config = () =>
      json({ ...config, account: { google: {}, provider } });
    jobs.triggerJobSchedule.mockClear();
    await account.requireReauthentication('token');
    expect(jobs.triggerJobSchedule).toHaveBeenCalledWith(server.syncScheduleId);
    await later(55_000);
    await check();
    expect(asked).toEqual({ config: 0, sockets: 0 });
    expect(server.server.attributes.signInProvider).toBeUndefined();

    await later(5_000 + spread);
    await check();
    expect(asked).toEqual({ config: 1, sockets: 0 });
    expect(server.server.attributes.signInProvider).toEqual(provider);
  });

  it('is left alone by the next tab, and after a reload', async () => {
    await cutOff();
    answers.config = () => busy('60');
    drop();
    await later(RECONNECT.first[1]);
    expect(asked).toEqual({ config: 1, sockets: 0 });

    for (let tabs = 0; tabs < 2; tabs++) {
      closeTab();
      const next = await openTab();
      expect(await next.server.confirmNodeStatesAtStartup()).toBe(false);
      await next.signs(20_000);
      expect(asked).toEqual({ config: 1, sockets: 0 });
    }
    answers.config = () => json(config);
    await later(20_000 + spread);
    expect(asked).toEqual({ config: 2, sockets: 1 });
    accept();
    expect(openSockets()).toBe(1);
  });

  it('gets no new connection from the next tab', async () => {
    await openTab();
    accept();
    await later(RECONNECT.stable);
    reset();
    answers.sockets = () => busy('40', 429);
    drop();
    await later(RECONNECT.first[1]);
    expect(asked.sockets).toBe(1);

    closeTab();
    const next = await openTab();
    answers.sockets = () => json({ id: 'ticket' });
    await next.signs(34_000);
    expect(asked.sockets).toBe(1);
    await later(6_000 + spread);
    expect(asked.sockets).toBe(2);
    accept();
    expect(openSockets()).toBe(1);
  });

  it('is waited for even when the try that it answered was given up', async () => {
    const { account } = await openTab();
    accept();
    await later(RECONNECT.stable);
    reset();
    const answer = Promise.withResolvers<Response>();
    answers.sockets = () => answer.promise;
    drop();
    await later(RECONNECT.first[1]);
    await later(RECONNECT.gap);
    account.socket.wake('online');
    answer.resolve(busy('40', 429));
    await later(35_000);
    expect(asked.sockets).toBe(1);
  });

  it('is not asked by the test of a new connection', async () => {
    const { app, account } = await openTab();
    accept();
    await later(RECONNECT.stable);
    reset();
    answers.sockets = () => busy('40', 429);
    // Says so as soon as it is known, and not only at the end.
    const first = account.socket.testConnection(10_000);
    await later(200);
    expect(await first).toBe(false);
    expect(asked.sockets).toBe(1);

    const again = new IpRestrictionFinishMutationHandler(app).handleMutation({
      type: 'ip-restriction.finish',
      accountId: 'account',
      expectedVersion: 1,
      keep: true,
    });
    await expect(again).rejects.toThrow(/asked this device to wait/);
    expect(asked).toEqual({ config: 0, sockets: 1 });
  });

  it('can be tested once the wait ends within the time for it', async () => {
    const { account } = await openTab();
    accept();
    await later(RECONNECT.stable);
    account.socket.restoreWait(Date.now() + 5_000);
    reset();
    const test = account.socket.testConnection(10_000);
    await later(4_900);
    expect(asked.sockets).toBe(0);
    await later(200);
    expect(asked.sockets).toBe(1);
    accept();
    await later(200);
    expect(await test).toBe(true);
  });

  it('does not make a very long wait run out at once', async () => {
    await openTab();
    accept();
    await later(RECONNECT.stable);
    reset();
    answers.sockets = () => busy(String(60 * 24 * 60 * 60));
    drop();
    await later(3 * 60 * 60_000);
    expect(asked.sockets).toBe(1);
  });
});

describe('answers that overtake each other', () => {
  const connected = async () => {
    const tab = await openTab();
    accept();
    await later(RECONNECT.stable);
    reset();
    return tab;
  };
  const heldAnswer = (kind: keyof typeof answers) => {
    const held = Promise.withResolvers<Response>();
    answers[kind] = () => held.promise;
    return held;
  };
  /** Nothing is asked for 35 of the 40 seconds, and then once by one tab. */
  const expectWait = async ({ signs }: Awaited<ReturnType<typeof openTab>>) => {
    reset();
    answers.config = () => json(config);
    answers.sockets = () => json({ id: 'ticket' });
    drop();
    await signs(35_000);
    expect(asked).toEqual({ config: 0, sockets: 0 });
    await later(5_000 + spread);
    expect(asked).toEqual({ config: 1, sockets: 1 });
    accept();
    await later(60_000);
    expect(asked).toEqual({ config: 1, sockets: 1 });
    expect(openSockets()).toBe(1);
  };

  it.each([
    [429, 'before'],
    [429, 'after'],
    [503, 'before'],
    [503, 'after'],
  ] as const)(
    'keeps the wait of a %s when the older check succeeds %s it',
    async (status, order) => {
      const tab = await connected();
      const older = heldAnswer('config');
      const first = tab.server.sync();
      await later(0);
      const newer = heldAnswer('config');
      const second = tab.server.sync();
      await later(0);
      expect(asked.config).toBe(2);

      const succeed = async () => {
        older.resolve(json(config));
        return first;
      };
      if (order === 'before') expect(await succeed()).toBe(true);
      newer.resolve(busy('40', status));
      expect(await second).toBe(false);
      if (order === 'after') expect(await succeed()).toBe(false);
      expect(tab.server.isAvailable).toBe(false);
      await expectWait(tab);
    }
  );

  it('keeps the wait when the check of the connection itself is the older one', async () => {
    const tab = await cutOff();
    const older = heldAnswer('config');
    drop();
    await later(RECONNECT.first[1]);
    expect(asked).toEqual({ config: 1, sockets: 0 });
    answers.config = () => busy('40');
    await tab.server.sync();
    older.resolve(json(config));
    await later(30_000);
    expect(asked).toEqual({ config: 2, sockets: 0 });
  });

  it('keeps the wait that the check at the start was told', async () => {
    const tab = await connected();
    answers.config = () => busy('40');
    expect(await tab.server.confirmNodeStatesAtStartup()).toBe(false);
    expect(tab.server.isAvailable).toBe(false);
    await expectWait(tab);
  });

  it('waits after a reload whose first check was told to, without any sign', async () => {
    await connected();
    closeTab();
    answers.config = () => busy('40');
    const { server } = await openTab();
    expect(await server.confirmNodeStatesAtStartup()).toBe(false);
    accept();
    await later(6_000);
    reset();
    answers.config = () => json(config);
    drop();
    await later(33_000);
    expect(asked).toEqual({ config: 0, sockets: 0 });
    await later(1_000 + spread);
    expect(asked).toEqual({ config: 1, sockets: 1 });
    accept();
    expect(openSockets()).toBe(1);
  });

  it('does not repeat a failed check once another one was told to wait', async () => {
    const { server } = await connected();
    answers.config = () => json({}, 500);
    // It would be repeated a second later.
    const first = server.sync();
    await later(100);
    expect(asked.config).toBe(1);
    answers.config = () => busy('40');
    await server.sync();
    await later(30_000);
    expect(await first).toBe(false);
    expect(asked.config).toBe(2);
  });

  it.each(['older', 'newer'] as const)(
    'opens no connection when the %s of two tries was told to wait',
    async (told) => {
      const { account } = await connected();
      const older = heldAnswer('sockets');
      drop();
      await later(RECONNECT.first[1]);
      await later(RECONNECT.gap);
      const newer = heldAnswer('sockets');
      account.socket.wake('online');
      await later(RECONNECT.online);
      expect(asked.sockets).toBe(2);

      const [refused, letIn] =
        told === 'older' ? [older, newer] : [newer, older];
      refused.resolve(busy('40', 429));
      await later(0);
      letIn.resolve(json({ id: 'ticket' }));
      await later(35_000);
      expect(asked.sockets).toBe(2);
      expect(sockets).toHaveLength(1);

      answers.sockets = () => json({ id: 'ticket' });
      await later(5_000 + spread);
      expect(asked.sockets).toBe(3);
      accept();
      expect(openSockets()).toBe(1);
    }
  );

  it('keeps the later wait when a tab that is gone stores its own late', async () => {
    const until = Date.now() + 60_000;
    await keepRetryTime(database, 'account', until);
    await keepRetryTime(database, 'account', until - 50_000);
    expect(await readRetryTime(database, 'account')).toBe(until);
    await keepRetryTime(database, 'account', until + 1_000);
    expect(await readRetryTime(database, 'account')).toBe(until + 1_000);
  });
});

describe('signing out', () => {
  /** Holds the removal of the regular check, the last step but one. */
  const hold = ({ jobs }: Awaited<ReturnType<typeof openTab>>) => {
    const held = Promise.withResolvers<void>();
    jobs.removeJobSchedule.mockImplementationOnce(() => held.promise);
    return held;
  };
  const logout = (app: AppService) =>
    new AccountLogoutMutationHandler(app).handleMutation({
      type: 'account.logout',
      accountId: 'account',
    });

  it('stops the planned try, and opens nothing until and after its end', async () => {
    const tab = await openTab();
    accept();
    await later(RECONNECT.stable);
    drop();
    reset();
    const held = hold(tab);
    const removal = logout(tab.app);
    await tab.signs(6_000);
    expect(asked.sockets).toBe(0);
    held.resolve();
    await removal;
    await later(600_000);
    tab.account.socket.wake('online');
    await later(600_000);
    expect(asked.sockets).toBe(0);
    expect(openSockets()).toBe(0);
  });

  it('drops the answer to a try from before', async () => {
    const tab = await openTab();
    accept();
    await later(RECONNECT.stable);
    const ticket = Promise.withResolvers<Response>();
    answers.sockets = () => ticket.promise;
    drop();
    await later(RECONNECT.first[1]);
    reset();
    const held = hold(tab);
    const removal = logout(tab.app);
    ticket.resolve(json({ id: 'ticket' }));
    await tab.signs(6_000);
    expect(sockets).toHaveLength(1);
    held.resolve();
    await removal;
    await later(600_000);
    expect(sockets).toHaveLength(1);
    expect(asked.sockets).toBe(0);
  });

  it('gives up a connection that is not open yet', async () => {
    const tab = await openTab();
    expect(sockets[0]!.readyState).toBe(0);
    const held = hold(tab);
    const removal = logout(tab.app);
    expect(sockets[0]!.readyState).toBe(3);
    held.resolve();
    await removal;
  });

  it('comes back when the account could not be removed', async () => {
    const tab = await openTab();
    accept();
    await later(RECONNECT.stable);
    drop();
    reset();
    const held = hold(tab);
    const removal = expect(logout(tab.app)).rejects.toThrow('disk fault');
    await later(6_000);
    expect(asked.sockets).toBe(0);
    held.reject(new Error('disk fault'));
    await removal;
    await later(RECONNECT.first[1]);
    expect(asked.sockets).toBe(1);
    accept();
    expect(tab.account.socket.isConnected()).toBe(true);
  });

  it('stays closed until the last of two sign-outs has failed', async () => {
    const { account } = await openTab();
    const first = account.socket.pause();
    const second = account.socket.pause();
    reset();
    first();
    first();
    account.socket.wake('online');
    await later(10_000);
    expect(asked.sockets).toBe(0);
    second();
    await later(0);
    expect(asked.sockets).toBe(1);
  });

  it('leaves nothing about the wait on the device', async () => {
    const tab = await openTab();
    accept();
    await later(RECONNECT.stable);
    const answer = Promise.withResolvers<Response>();
    answers.sockets = () => answer.promise;
    drop();
    await later(RECONNECT.first[1]);
    await logout(tab.app);
    answer.resolve(busy('40', 429));
    await later(1_000);
    expect(await database.selectFrom('metadata').selectAll().execute()).toEqual(
      []
    );
  });
});
