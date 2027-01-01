import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import ky from 'ky';
import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type LoginSuccessOutput, WorkspaceStatus } from '@colanode/core';

import { AccountService } from './account-service';
import { AccountSessions } from './account-sessions';
import { appDatabaseMigrations } from '../../databases/app/migrations';
import type { AppDatabaseSchema } from '../../databases/app/schema';
import { AuthMutationHandlerBase } from '../../handlers/mutations/auth/base';
import { ProviderLoginMutationHandler } from '../../handlers/mutations/auth/provider-login';
import { eventBus } from '../../lib/event-bus';
import {
  getSignedOutReason,
  unnamedPreviousServer,
} from '../../lib/server-instance';
import type { AccountUnsentChanges } from '../../queries';
import { AppService } from '../app-service';
import { ServerService } from '../server-service';

vi.mock('isomorphic-ws', () => ({
  default: class {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 0;
    close() {
      this.readyState = 3;
    }
  },
}));

class SignIn extends AuthMutationHandlerBase {
  run(login: LoginSuccessOutput, server: ServerService) {
    return this.handleLoginSuccess(
      login,
      server,
      this.captureSessionRevision()
    );
  }
}

interface FakeServer {
  instanceId?: string;
  /** The account each token belongs to. */
  tokens: Record<string, { id: string; email: string }>;
}
const first = 'aaaaaaaa-1111-4111-8111-111111111111';
const second = 'bbbbbbbb-2222-4222-8222-222222222222';
const none: AccountUnsentChanges = { edits: 0, files: 0, values: 0 };
const old = { id: 'account-old', email: 'person@example.invalid' };
const now = { id: 'account-new', email: 'Person@example.invalid' };

const json = (value: object, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const workspaceOf = (accountId: string) => ({
  id: `workspace-${accountId}`,
  name: 'Workspace',
  status: WorkspaceStatus.Active,
  user: { id: `user-${accountId}`, accountId, role: 'owner' as const },
});
const snapshot = (account: { id: string; email: string }) => ({
  account: { ...account, name: 'Person' },
  workspaces: [workspaceOf(account.id)],
});

/** Whatever answers at the address right now. */
let live: FakeServer | (() => Response | Promise<Response>);
let tokensSeen: string[];
let unsent: AccountUnsentChanges | null;
let database: Kysely<AppDatabaseSchema>;
let close = () => {};

const answer = async (input: string | URL | Request, init?: RequestInit) => {
  const request = new Request(input, init);
  const { pathname } = new URL(request.url);
  if (typeof live === 'function') return live();
  if (pathname === '/config')
    return json({
      name: 'Test',
      avatar: '',
      version: 'local',
      sha: 'test',
      instanceId: live.instanceId,
    });
  if (pathname.endsWith('/auth/provider/complete')) {
    const [entry] = Object.entries(live.tokens);
    if (!entry) return json({ code: 'forbidden', message: 'No' }, 403);
    return json({
      type: 'success',
      ...snapshot(entry[1]),
      token: entry[0],
      deviceId: `device-${entry[0]}`,
    });
  }
  const token = request.headers.get('authorization')?.replace('Bearer ', '');
  if (token) tokensSeen.push(token);
  const account = live.tokens[token ?? ''];
  if (!account)
    return json({ code: 'session_expired', message: 'Sign in again' }, 401);
  if (pathname.endsWith('/accounts/sync'))
    return json({ ...snapshot(account), serverInstanceId: live.instanceId });
  return json({ id: 'ticket' });
};

const open = async () => {
  const app = Object.create(AppService.prototype) as AppService;
  const accounts = new Map<string, AccountService>();
  Object.assign(app, {
    database,
    accounts,
    servers: new Map(),
    workspaces: new Map(),
    accountSessions: new AccountSessions(),
    client: ky.create({ retry: 0 }),
    jobs: {
      upsertJobSchedule: vi.fn(async () => {}),
      removeJobSchedule: vi.fn(async () => {}),
      triggerJobSchedule: vi.fn(async () => {}),
      addJob: vi.fn(async () => {}),
    },
    mediator: { executeQuery: async () => unsent },
    path: {
      workspaceDatabase: (id: string) => id,
      workspace: (id: string) => id,
    },
    kysely: { delete: vi.fn(async () => {}) },
    fs: { delete: vi.fn(async () => {}) },
    initWorkspace: vi.fn(async () => {}),
  });
  const subscription = eventBus.subscribe((event) => {
    if (event.type === 'account.deleted') accounts.delete(event.account.id);
  });
  close = () => {
    eventBus.unsubscribe(subscription);
    for (const account of accounts.values()) account.dispose();
  };
  const server = await app.initServer(
    await database.selectFrom('servers').selectAll().executeTakeFirstOrThrow()
  );
  const signIn = new SignIn(app);
  return {
    app,
    server,
    signIn: (account: { id: string; email: string }, token: string) =>
      signIn.run(
        {
          type: 'success',
          ...snapshot(account),
          token,
          deviceId: `device-${token}`,
        },
        server
      ),
    account: (id: string) => app.getAccount(id)!,
    reason: (id: string) =>
      getSignedOutReason(app.getAccount(id)!.account, server.server.attributes),
    stored: async () =>
      Object.fromEntries(
        (
          await database
            .selectFrom('accounts')
            .select(['id', 'token', 'server_instance'])
            .execute()
        ).map(({ id, token, server_instance }) => [
          id,
          { signedIn: !!token, server: server_instance },
        ])
      ),
  };
};

/** Signed in and synchronized with the server there was. */
const used = async (instanceId?: string) => {
  live = { instanceId, tokens: { 'old-token': old } };
  const device = await open();
  await device.server.sync();
  await device.signIn(old, 'old-token');
  await device.account(old.id).sync();
  tokensSeen = [];
  return device;
};

beforeEach(async () => {
  tokensSeen = [];
  unsent = none;
  vi.stubGlobal('fetch', vi.fn(answer));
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
  await database
    .insertInto('servers')
    .values({
      domain: 'server.example',
      name: 'Test',
      avatar: '',
      attributes: '{}',
      version: 'local',
      created_at: new Date().toISOString(),
    })
    .execute();
});

afterEach(async () => {
  close();
  vi.unstubAllGlobals();
  await database.destroy();
});

describe('another server at the same address', () => {
  it('signs out before the old token is sent there, and keeps the data', async () => {
    const device = await used(first);
    expect(await device.stored()).toEqual({
      [old.id]: { signedIn: true, server: first },
    });

    live = { instanceId: second, tokens: {} };
    await device.server.sync();
    await device.account(old.id).sync();

    expect(tokensSeen).toEqual([]);
    expect(await device.stored()).toEqual({
      [old.id]: { signedIn: false, server: first },
    });
    expect(device.reason(old.id)).toBe('replaced');
    expect(
      await database.selectFrom('workspaces').select('user_id').execute()
    ).toHaveLength(1);
  });

  it('is suspected by a device that never learned which server it used', async () => {
    const device = await used();
    expect(await device.stored()).toEqual({
      [old.id]: { signedIn: true, server: null },
    });

    live = { instanceId: second, tokens: {} };
    await device.account(old.id).sync();
    expect(device.app.jobs.triggerJobSchedule).toHaveBeenCalledWith(
      'server.sync.server.example'
    );
    await device.server.sync();

    expect(device.account(old.id).token).toBe('');
    expect(device.reason(old.id)).toBe('unrecognized');
  });

  it.each([
    ['known', first],
    ['not known', undefined],
  ])(
    'lets the person in with the same address, and clears what is left (%s)',
    async (_, instanceId) => {
      const device = await used(instanceId);
      live = { instanceId: second, tokens: { 'new-token': now } };
      await device.account(old.id).sync();
      await device.server.sync();

      await device.signIn(now, 'new-token');
      await device.account(now.id).sync();

      expect(await device.stored()).toEqual({
        [now.id]: { signedIn: true, server: second },
      });
      expect(
        await database.selectFrom('workspaces').select('user_id').execute()
      ).toEqual([{ user_id: `user-${now.id}` }]);
    }
  );

  it.each([
    ['known', first],
    ['not known', undefined],
  ])('lets in who signs in at the organization (%s)', async (_, instanceId) => {
    const device = await used(instanceId);
    live = { instanceId: second, tokens: { 'new-token': now } };
    await device.account(old.id).sync();
    await device.server.sync();

    await new ProviderLoginMutationHandler(device.app).handleMutation({
      type: 'provider.login',
      server: 'server.example',
      proof: { type: 'ticket', ticket: 'ticket', verifier: 'verifier' },
    });
    await device.account(now.id).sync();

    expect(await device.stored()).toEqual({
      [now.id]: { signedIn: true, server: second },
    });
  });

  it.each([
    ['an edit', { ...none, edits: 1 }],
    ['a file', { ...none, files: 1 }],
    ['a value to choose', { ...none, values: 1 }],
    ['something that could not be counted', null],
  ])('does not clear %s that was not sent', async (_, left) => {
    const device = await used();
    unsent = left;
    live = { instanceId: second, tokens: { 'new-token': now } };
    await device.account(old.id).sync();
    await device.server.sync();
    await device.signIn(now, 'new-token');
    await device.account(now.id).sync();
    await device.account(now.id).sync();

    expect(await device.stored()).toEqual({
      [old.id]: { signedIn: false, server: unnamedPreviousServer },
      [now.id]: { signedIn: true, server: second },
    });
    // By now it is certain.
    expect(device.reason(old.id)).toBe('replaced');
  });

  it('does not end a new sign-in when its settings are read late', async () => {
    const device = await used(first);
    live = { instanceId: second, tokens: { 'new-token': now } };
    await device.signIn(now, 'new-token');
    await device.server.sync();
    expect(device.account(now.id).token).toBe('new-token');
    expect(device.account(old.id).token).toBe('');
  });
});

describe('still the same server', () => {
  it.each([
    ['is out of reach', () => Promise.reject(new TypeError('Failed'))],
    ['answers with an error', () => json({}, 502)],
    ['does not say which one it is', () => json({ name: 'Test' })],
    ['says something odd', () => json({ name: 'Test', instanceId: { a: 1 } })],
  ])('stays signed in when it %s', async (_, response) => {
    const device = await used(first);
    live = response as () => Response;
    await device.server.sync({ retry: 0 });
    expect(device.account(old.id).token).toBe('old-token');
    expect(device.server.server.attributes.instanceId).toBe(first);
  });

  it('stays signed in when it starts to say which one it is', async () => {
    const device = await used();
    live = { instanceId: first, tokens: { 'old-token': old } };
    await device.server.sync();
    await device.account(old.id).sync();
    expect(await device.stored()).toEqual({
      [old.id]: { signedIn: true, server: first },
    });
  });

  it('only asks for the same account again when the session ended', async () => {
    const device = await used(first);
    live = { instanceId: first, tokens: {} };
    await device.account(old.id).sync();
    await device.server.sync();
    expect(device.account(old.id).token).toBe('');
    expect(device.reason(old.id)).toBe('expired');
  });

  it.each([first, undefined])(
    'keeps a second account that is signed out (%s)',
    async (instanceId) => {
      const device = await used(instanceId);
      const other = { id: 'account-2', email: 'other@example.invalid' };
      live = { instanceId: first, tokens: { 'other-token': other } };
      await device.account(old.id).sync();
      await device.server.sync();
      await device.signIn(other, 'other-token');
      await device.account(other.id).sync();
      expect(Object.keys(await device.stored()).sort()).toEqual([
        other.id,
        old.id,
      ]);
    }
  );

  it('takes the same account back after its data was moved to a new server', async () => {
    const device = await used(first);
    live = { instanceId: second, tokens: { again: old } };
    await device.server.sync();
    unsent = { ...none, edits: 1 };
    await device.signIn(old, 'again');
    await device.server.sync();
    await device.account(old.id).sync();
    expect(await device.stored()).toEqual({
      [old.id]: { signedIn: true, server: second },
    });
  });
});
