import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { WorkspaceStatus, type LoginSuccessOutput } from '@colanode/core';

import { AuthMutationHandlerBase } from './base';
import { EmailLoginMutationHandler } from './email-login';
import { EmailRegisterMutationHandler } from './email-register';
import { EmailVerifyMutationHandler } from './email-verify';
import { GoogleLoginMutationHandler } from './google-login';
import { appDatabaseMigrations } from '../../../databases/app/migrations';
import type {
  AppDatabaseSchema,
  SelectWorkspace,
} from '../../../databases/app/schema';
import { eventBus } from '../../../lib/event-bus';
import { mapWorkspace } from '../../../lib/mappers';
import { MutationError } from '../../../mutations';
import { removeAccountFromDevice } from '../../../services/accounts/account-removal';
import { AccountService } from '../../../services/accounts/account-service';
import { AccountSessions } from '../../../services/accounts/account-sessions';
import { AppService } from '../../../services/app-service';
import type { ServerService } from '../../../services/server-service';
import { WorkspaceService } from '../../../services/workspaces/workspace-service';
import type { Account, Event, Workspace } from '../../../types';
import { AccountListQueryHandler } from '../../queries/accounts/accounts-list';
import { WorkspaceListQueryHandler } from '../../queries/workspaces/workspace-list';
import { AccountLogoutMutationHandler } from '../accounts/account-logout';
import { MetadataDeleteMutationHandler } from '../apps/metadata-delete';
import { MetadataUpdateMutationHandler } from '../apps/metadata-update';

class TestHandler extends AuthMutationHandlerBase {
  public capture() {
    return this.captureSessionRevision();
  }

  public run(
    login: LoginSuccessOutput,
    server: ServerService,
    revision = this.capture()
  ) {
    return this.handleLoginSuccess(login, server, revision);
  }

  public restore(
    account: AccountService,
    login: LoginSuccessOutput,
    revision = this.capture()
  ) {
    return this.handleRestoreSession(account, login, revision);
  }
}

const server = (domain = 'server.example') =>
  ({
    domain,
    httpBaseUrl: 'http://example.invalid',
    syncScheduleId: `server.sync.${domain}`,
    isAvailable: false,
  }) as ServerService;

const login = (
  token = 'new-token',
  id = 'account-1',
  withWorkspace = false
): LoginSuccessOutput => ({
  type: 'success',
  account: { id, name: 'Test', email: 'test@example.invalid' },
  token,
  deviceId: token + '-device',
  workspaces: withWorkspace
    ? [
        {
          id: 'workspace-1',
          name: 'Workspace',
          status: WorkspaceStatus.Active,
          user: { id: 'member-' + id, accountId: id, role: 'owner' },
        },
      ]
    : [],
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The production app services, backed by real local SQLite and dummy socket/jobs. */
async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const database = new Kysely<AppDatabaseSchema>({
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
  const migration = await new Migrator({
    db: database,
    provider: { getMigrations: async () => appDatabaseMigrations },
  }).migrateToLatest();
  if (migration.error) throw migration.error;
  const app = Object.create(AppService.prototype) as AppService;
  const accounts = new Map<string, AccountService>();
  const workspaces = new Map<string, WorkspaceService>();
  const events: Event[] = [];
  const jobs = {
    upsertJobSchedule: vi.fn(async () => {}),
    removeJobSchedule: vi.fn(async () => {}),
    triggerJobSchedule: vi.fn(),
    addJob: vi.fn(async () => {}),
  };
  const primary = server();
  const other = server('other.example');
  const subscription = eventBus.subscribe((event) => {
    events.push(event);
    if (event.type === 'account.deleted') accounts.delete(event.account.id);
    if (event.type === 'workspace.deleted')
      workspaces.delete(event.workspace.userId);
  });
  const schedulePending = vi.fn(async () => {});
  const workspaceInit = vi.fn(async (row: SelectWorkspace) => {
    const existing = workspaces.get(row.user_id);
    if (existing) return existing;
    const workspace = mapWorkspace(row);
    const service = {
      account: accounts.get(row.account_id),
      accountId: row.account_id,
      userId: row.user_id,
      updateWorkspace: vi.fn(),
      mutations: { schedulePending },
      delete: async () => {
        await database
          .deleteFrom('workspaces')
          .where('user_id', '=', row.user_id)
          .execute();
        eventBus.publish({ type: 'workspace.deleted', workspace });
      },
    } as unknown as WorkspaceService;
    workspaces.set(row.user_id, service);
    return service;
  });
  Object.assign(app, {
    database,
    accountSessions: new AccountSessions(),
    accounts,
    workspaces,
    adopted: new Set(),
    servers: new Map([
      [primary.domain, primary],
      [other.domain, other],
    ]),
    client: { extend: () => ({}) },
    jobs,
    path: {
      workspaceDatabase: (id: string) => id,
      workspace: (id: string) => id,
    },
    kysely: { delete: vi.fn(async () => {}) },
    fs: { delete: vi.fn(async () => {}) },
    initWorkspace: workspaceInit,
  });
  onTestFinished(async () => {
    for (const account of accounts.values()) account.dispose();
    eventBus.unsubscribe(subscription);
    await database.destroy();
  });
  return {
    app,
    database,
    handler: new TestHandler(app),
    primary,
    other,
    jobs,
    workspaceInit,
    schedulePending,
    events,
    stored: () =>
      database
        .selectFrom('accounts')
        .selectAll()
        .where('id', '=', 'account-1')
        .executeTakeFirst(),
  };
}

describe('signing in again on an account this device already holds', () => {
  it.each(['theme.font', 'theme.appearance'])(
    'orders %s writes with logout and rejects stale choices after account replacement',
    async (key) => {
      const f = await fixture();
      await f.handler.run(login(), f.primary);
      const handler = new MetadataUpdateMutationHandler(f.app);
      const id = 'account-1';
      const save = (value: string) =>
        handler.handleMutation({
          type: 'metadata.update',
          namespace: id,
          key,
          value,
        });
      const read = async () =>
        (
          await f.database
            .selectFrom('metadata')
            .select('value')
            .where('namespace', '=', id)
            .where('key', '=', key)
            .executeTakeFirst()
        )?.value;
      const remove = () =>
        new MetadataDeleteMutationHandler(f.app).handleMutation({
          type: 'metadata.delete',
          namespace: id,
          key,
        });
      const first = save('first');
      const second = save('second');
      await Promise.all([first, second]);
      expect(await read()).toBe('second');
      const pending = save('pending');
      const logout = f.app.getAccount(id)!.logout();
      const queued = save('queued');
      expect((await pending).success).toBe(true);
      await logout;
      expect((await queued).success).toBe(false);
      expect((await save('deleted')).success).toBe(false);
      expect(await read()).toBeUndefined();
      await f.handler.run(login('next'), f.primary);
      const gate = deferred();
      const held = f.app.accountSessions.run(id, () => gate.promise);
      const replacement = f.handler.run(login('replacement'), f.primary);
      const stale = save('stale');
      const staleDelete = remove();
      gate.resolve();
      await held;
      await replacement;
      expect((await stale).success).toBe(false);
      expect((await staleDelete).success).toBe(false);
      expect((await save('fresh')).success).toBe(true);
      expect(await read()).toBe('fresh');
    }
  );

  it('cannot recreate a deleted account preference with a delayed theme write', async () => {
    const f = await fixture();
    await f.handler.run(login(), f.primary);
    const namespace = 'account-1';
    await f.app.getAccount(namespace)!.logout();
    const result = await new MetadataUpdateMutationHandler(
      f.app
    ).handleMutation({
      type: 'metadata.update',
      namespace,
      key: 'theme.appearance',
      value: '"classic"',
    });
    expect(
      await f.database
        .selectFrom('metadata')
        .select('key')
        .where('namespace', '=', namespace)
        .execute()
    ).toEqual([]);
    expect(result.success).toBe(false);
  });

  it('keeps rapid theme changes in order and isolates expired sessions from other accounts', async () => {
    const f = await fixture();
    await f.handler.run(login('original'), f.primary);
    await f.handler.run(login('other', 'account-2'), f.primary);
    const id = 'account-1';
    const key = 'theme.appearance';
    const update = new MetadataUpdateMutationHandler(f.app);
    const remove = () =>
      new MetadataDeleteMutationHandler(f.app).handleMutation({
        type: 'metadata.delete',
        namespace: id,
        key,
      });
    const save = (value: string, namespace = id) =>
      update.handleMutation({
        type: 'metadata.update',
        namespace,
        key,
        value,
      });
    const read = async (namespace = id) =>
      (
        await f.database
          .selectFrom('metadata')
          .select('value')
          .where('namespace', '=', namespace)
          .where('key', '=', key)
          .executeTakeFirst()
      )?.value;
    const gate = deferred();
    const held = f.app.accountSessions.run(id, () => gate.promise);
    const writes = Promise.all([save('classic'), remove(), save('tsuzunowa')]);
    await save('classic', 'account-2');
    expect(await read('account-2')).toBe('classic');
    gate.resolve();
    await held;
    expect((await writes).every((result) => result.success)).toBe(true);
    expect(await read()).toBe('tsuzunowa');
    await Promise.all([save('classic'), remove()]);
    expect(await read()).toBeUndefined();
    await save('tsuzunowa');
    const account = f.app.getAccount(id)!;
    const expired = account.requireReauthentication('original');
    const queued = remove();
    await expired;
    expect((await queued).success).toBe(false);
    expect((await save('classic')).success).toBe(false);
    expect((await remove()).success).toBe(false);
    expect(await read()).toBe('tsuzunowa');
    expect(await read('account-2')).toBe('classic');
    await account.logout();
    await save('late');
    expect(await read()).toBeUndefined();
  });

  it('reuses the account row after the last workspace is removed', async () => {
    const f = await fixture();
    await f.handler.run(login('old-token'), f.primary);
    const account = f.app.getAccount('account-1')!;
    await f.handler.run(login('new-token'), f.primary);
    expect(f.app.getAccount('account-1')).toBe(account);
    expect(account.token).toBe('new-token');
    expect((await f.stored())?.token).toBe('new-token');
    expect(
      await f.database.selectFrom('accounts').selectAll().execute()
    ).toHaveLength(1);
  });

  it('refuses an account that belongs to another server', async () => {
    const f = await fixture();
    await f.handler.run(login('old-token'), f.primary);
    await expect(f.handler.run(login(), f.other)).rejects.toThrow(
      /another server/
    );
    expect((await f.stored())?.token).toBe('old-token');
  });

  it('rebuilds a row left by failed initialization and updates existing account/workspace lists', async () => {
    const f = await fixture();
    f.jobs.upsertJobSchedule.mockRejectedValueOnce(
      new Error('internal init fault')
    );
    const failed = await f.handler
      .run(login('old-token', 'account-1', true), f.primary)
      .catch((error) => error);
    expect(failed).toBeInstanceOf(MutationError);
    expect(failed.message).toMatch(/could not save/);
    expect(failed.message).not.toMatch(/internal init fault/);
    expect(f.app.getAccount('account-1')).toBeNull();
    expect((await f.stored())?.token).toBe('old-token');
    expect(
      f.events.filter((event) => event.type === 'account.created')
    ).toHaveLength(0);

    await f.handler.run(login('new-token', 'account-1', true), f.primary);
    expect(f.app.getAccount('account-1')?.token).toBe('new-token');
    expect((await f.stored())?.token).toBe('new-token');
    expect(
      await f.database.selectFrom('workspaces').selectAll().execute()
    ).toHaveLength(1);
    const accountQuery = new AccountListQueryHandler(f.app);
    const workspaceQuery = new WorkspaceListQueryHandler(f.app);
    let visibleAccounts: Account[] = [];
    let visibleWorkspaces: Workspace[] = [];
    for (const event of f.events) {
      const accountChange = await accountQuery.checkForChanges(
        event,
        { type: 'account.list' },
        visibleAccounts
      );
      if (accountChange.hasChanges && accountChange.result)
        visibleAccounts = accountChange.result;
      const workspaceChange = await workspaceQuery.checkForChanges(
        event,
        { type: 'workspace.list' },
        visibleWorkspaces
      );
      if (workspaceChange.hasChanges && workspaceChange.result)
        visibleWorkspaces = workspaceChange.result;
    }
    expect(visibleAccounts.map(({ id, token }) => ({ id, token }))).toEqual([
      { id: 'account-1', token: 'new-token' },
    ]);
    expect(visibleWorkspaces.map(({ userId }) => userId)).toEqual([
      'member-account-1',
    ]);
    // A list that already obtained the durable row also stays duplicate-free.
    const repeated = await accountQuery.checkForChanges(
      { type: 'account.updated', account: visibleAccounts[0]! },
      { type: 'account.list' },
      visibleAccounts
    );
    expect(repeated.hasChanges && repeated.result).toHaveLength(1);
  });

  it('keeps the signed-out requirement and schedules previously queued edits on reauthentication', async () => {
    const f = await fixture();
    await f.handler.run(login('old-token', 'account-1', true), f.primary);
    const account = f.app.getAccount('account-1')!;
    await expect(f.handler.restore(account, login())).rejects.toThrow(
      /already-signed-in/
    );
    const stale = f.handler.capture();
    await account.requireReauthentication('old-token');
    expect(account.token).toBe('');
    expect((await f.stored())?.token).toBe('');
    // The ways to sign in may have changed as well.
    expect(f.jobs.triggerJobSchedule).toHaveBeenLastCalledWith(
      f.primary.syncScheduleId
    );
    await expect(f.handler.restore(account, login(), stale)).rejects.toThrow(
      /session changed/
    );
    await f.handler.restore(account, login('new-token', 'account-1', true));
    expect(account.token).toBe('new-token');
    expect(f.schedulePending).toHaveBeenCalledTimes(1);
    expect(
      await f.database.selectFrom('workspaces').selectAll().execute()
    ).toHaveLength(1);
  });
});

it('keeps account and workspace rows after local deletion fails, then retries safely', async () => {
  const f = await fixture();
  await f.handler.run(login('token', 'account-1', true), f.primary);
  const workspace = f.app.getWorkspace('member-account-1')!;
  const originalDelete = workspace.delete.bind(workspace);
  vi.spyOn(workspace, 'delete')
    .mockRejectedValueOnce(new Error('synthetic disk fault'))
    .mockImplementation(originalDelete);
  await expect(removeAccountFromDevice(f.app, 'account-1')).rejects.toThrow(
    'synthetic disk fault'
  );
  expect(await f.stored()).toBeDefined();
  expect(
    await f.database.selectFrom('workspaces').selectAll().execute()
  ).toHaveLength(1);
  await expect(removeAccountFromDevice(f.app, 'account-1')).resolves.toBe(true);
  expect(await f.stored()).toBeUndefined();
  expect(
    await f.database.selectFrom('workspaces').selectAll().execute()
  ).toHaveLength(0);
});

it('serializes explicit removal with a new sign-in and preserves other accounts', async () => {
  const f = await fixture();
  await f.handler.run(login('old-token'), f.primary);
  await f.handler.run(login('other-token', 'account-2'), f.primary);
  const entered = deferred(),
    release = deferred();
  f.jobs.removeJobSchedule.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
  });
  const removal = removeAccountFromDevice(f.app, 'account-1');
  await entered.promise;
  const fresh = f.handler.run(login('fresh-token'), f.primary);
  release.resolve();
  await removal;
  await fresh;
  expect((await f.stored())?.token).toBe('fresh-token');
  expect(
    (
      await f.database
        .selectFrom('accounts')
        .selectAll()
        .where('id', '=', 'account-2')
        .executeTakeFirst()
    )?.token
  ).toBe('other-token');
});

it('retries after a file deletion failure without disposing an open workspace twice', async () => {
  const f = await fixture();
  await f.handler.run(login('token', 'account-1', true), f.primary);
  const service = f.app.getWorkspace('member-account-1')!;
  const destroy = vi.fn(async () => {});
  Object.assign(service, {
    workspace: mapWorkspace(
      await f.database
        .selectFrom('workspaces')
        .selectAll()
        .executeTakeFirstOrThrow()
    ),
    database: { destroy },
    synchronizer: { destroy: vi.fn() },
    keptValues: { destroy: vi.fn() },
    radar: { destroy: vi.fn() },
    paths: { directory: 'saved', database: 'saved.db' },
    dispose: WorkspaceService.prototype.dispose,
    delete: WorkspaceService.prototype.delete,
  });
  vi.mocked(f.app.fs.delete).mockRejectedValueOnce(
    new Error('synthetic file fault')
  );
  await expect(removeAccountFromDevice(f.app, 'account-1')).rejects.toThrow(
    'synthetic file fault'
  );
  expect(await f.stored()).toBeDefined();
  expect(f.app.getWorkspace('member-account-1')).toBeNull();
  await expect(removeAccountFromDevice(f.app, 'account-1')).resolves.toBe(true);
  expect(destroy).toHaveBeenCalledTimes(1);
  expect(await f.stored()).toBeUndefined();
});

it('requires a signed-out session for the reauthentication escape hatch', async () => {
  const f = await fixture();
  await f.handler.run(login('live-token'), f.primary);
  await expect(
    removeAccountFromDevice(f.app, 'account-1', true)
  ).rejects.toThrow(/signed in again/);
  expect((await f.stored())?.token).toBe('live-token');
});

describe('overlapping authentication and account lifecycle changes', () => {
  it('rejects a stale response while the first committed session initializes a workspace', async () => {
    const f = await fixture();
    await f.handler.run(login('original-token'), f.primary);
    const revision = f.handler.capture();
    const entered = deferred(),
      release = deferred();
    f.workspaceInit.mockImplementationOnce(async (row) => {
      entered.resolve();
      await release.promise;
      // No use of a service identity until initialization is released.
      return { userId: row.user_id } as WorkspaceService;
    });
    const first = f.handler.run(
      login('first-token', 'account-1', true),
      f.primary,
      revision
    );
    await entered.promise;
    const account = f.app.getAccount('account-1')!;
    expect(account.token).toBe('first-token');
    const second = f.handler.run(login('second-token'), f.primary, revision);
    const expired = account.requireReauthentication('original-token');
    const rejection = expect(second).rejects.toThrow(/session changed/);
    release.resolve();
    await first;
    await rejection;
    await expired;
    expect(account.token).toBe('first-token');
    expect((await f.stored())?.token).toBe('first-token');
    expect(
      await f.database.selectFrom('workspaces').selectAll().execute()
    ).toHaveLength(1);
  });

  it('rejects a stale response while the first account row exists but its service is still initializing', async () => {
    const f = await fixture();
    const revision = f.handler.capture();
    const entered = deferred(),
      release = deferred();
    f.jobs.upsertJobSchedule.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const first = f.handler.run(login('first-token'), f.primary, revision);
    await entered.promise;
    expect(f.app.getAccount('account-1')).toBeNull();
    expect((await f.stored())?.token).toBe('first-token');
    const second = f.handler.run(login('second-token'), f.primary, revision);
    const rejection = expect(second).rejects.toThrow(/session changed/);
    release.resolve();
    await first;
    await rejection;
    expect(f.app.getAccount('account-1')?.token).toBe('first-token');
    expect((await f.stored())?.token).toBe('first-token');
    expect(f.jobs.upsertJobSchedule).toHaveBeenCalledTimes(1);
  });

  it('rejects an old response during and after logout without recreating the account', async () => {
    const f = await fixture();
    await f.handler.run(login('original-token'), f.primary);
    const old = f.handler.capture();
    const account = f.app.getAccount('account-1')!;
    const entered = deferred(),
      release = deferred();
    f.jobs.removeJobSchedule.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const logout = account.logout();
    await entered.promise;
    expect(await f.stored()).toBeUndefined();
    const delayed = f.handler.run(login('delayed-token'), f.primary, old);
    const rejection = expect(delayed).rejects.toThrow(/session changed/);
    release.resolve();
    await logout;
    await rejection;
    await expect(
      f.handler.run(login('later-old-token'), f.primary, old)
    ).rejects.toThrow(/session changed/);
    expect(await f.stored()).toBeUndefined();
    expect(f.app.getAccount('account-1')).toBeNull();
    await f.handler.run(login('fresh-token'), f.primary);
    expect((await f.stored())?.token).toBe('fresh-token');
    // A stale service must not delete a new service for the same account ID.
    await account.logout();
    expect((await f.stored())?.token).toBe('fresh-token');
  });

  it('does not make concurrent sign-ins for different accounts invalidate one another', async () => {
    const f = await fixture();
    const revision = f.handler.capture();
    await Promise.all([
      f.handler.run(login('first-token', 'account-1'), f.primary, revision),
      f.handler.run(login('other-token', 'account-2'), f.primary, revision),
    ]);
    expect(
      f.app
        .getAccounts()
        .map((account) => account.token)
        .sort()
    ).toEqual(['first-token', 'other-token']);
    expect(
      await f.database.selectFrom('accounts').selectAll().execute()
    ).toHaveLength(2);
  });
});

it('refuses a local compare-and-swap that loses to a different stored token', async () => {
  const f = await fixture();
  await f.handler.run(login('old-token'), f.primary);
  await f.database
    .updateTable('accounts')
    .where('id', '=', 'account-1')
    .set({ token: 'other-stored-token' })
    .execute();
  await expect(f.handler.run(login('new-token'), f.primary)).rejects.toThrow(
    /finished first/
  );
  expect((await f.stored())?.token).toBe('other-stored-token');
});

it.each([
  [
    'email login',
    (app: AppService, domain: string) =>
      new EmailLoginMutationHandler(app).handleMutation({
        type: 'email.login',
        server: domain,
        email: 'test@example.invalid',
        password: 'fixture-password',
      }),
  ],
  [
    'email registration',
    (app: AppService, domain: string) =>
      new EmailRegisterMutationHandler(app).handleMutation({
        type: 'email.register',
        server: domain,
        email: 'test@example.invalid',
        password: 'fixture-password',
        name: 'Fixture',
      }),
  ],
  [
    'email verify',
    (app: AppService, domain: string) =>
      new EmailVerifyMutationHandler(app).handleMutation({
        type: 'email.verify',
        server: domain,
        id: 'fixture',
        otp: '123456',
      }),
  ],
  [
    'Google login',
    (app: AppService, domain: string) =>
      new GoogleLoginMutationHandler(app).handleMutation({
        type: 'google.login',
        server: domain,
        code: 'fixture',
      }),
  ],
] as const)(
  'captures the revision before the %s HTTP request',
  async (_name, run) => {
    const f = await fixture();
    const entered = deferred(),
      release = deferred();
    Object.assign(f.app.client, {
      post: () => ({
        json: async () => {
          entered.resolve();
          await release.promise;
          return login('stale-token');
        },
      }),
    });
    const delayed = run(f.app, f.primary.domain);
    const rejection = expect(delayed).rejects.toThrow(/session changed/);
    await entered.promise;
    await f.handler.run(login('winner-token'), f.primary);
    release.resolve();
    await rejection;
    expect((await f.stored())?.token).toBe('winner-token');
  }
);

it('retires a removed account even if ancillary logout cleanup fails', async () => {
  const f = await fixture();
  await f.handler.run(login('old-token'), f.primary);
  const old = f.handler.capture();
  f.jobs.removeJobSchedule.mockRejectedValueOnce(new Error('cleanup fault'));
  await f.app.getAccount('account-1')!.logout();
  expect(await f.stored()).toBeUndefined();
  expect(f.app.getAccount('account-1')).toBeNull();
  await expect(
    f.handler.run(login('stale-token'), f.primary, old)
  ).rejects.toThrow(/session changed/);
  await f.handler.run(login('fresh-token'), f.primary);
  expect((await f.stored())?.token).toBe('fresh-token');
});

it('does not apply an old account sync snapshot after replacing its session', async () => {
  const f = await fixture();
  await f.handler.run(login('old-token'), f.primary);
  const account = f.app.getAccount('account-1')!;
  const entered = deferred(),
    release = deferred();
  Object.assign(f.primary, { isAvailable: true });
  Object.assign(account.client, {
    post: () => ({
      json: async () => {
        entered.resolve();
        await release.promise;
        return login('old-token');
      },
    }),
  });
  const sync = account.sync();
  await entered.promise;
  Object.assign(f.primary, { isAvailable: false });
  await f.handler.run(login('new-token', 'account-1', true), f.primary);
  release.resolve();
  await sync;
  expect(account.token).toBe('new-token');
  expect((await f.stored())?.token).toBe('new-token');
  expect(
    await f.database.selectFrom('workspaces').selectAll().execute()
  ).toHaveLength(1);
});

describe('leaving a reauthentication that cannot succeed', () => {
  /** A signed-out account whose email the server now knows under another ID. */
  async function stuck() {
    const f = await fixture();
    await f.handler.run(login('old-token', 'account-1', true), f.primary);
    await f.app.getAccount('account-1')!.requireReauthentication('old-token');
    const removedFiles = vi.fn(async () => {});
    Object.assign(f.app, {
      kysely: { delete: removedFiles },
      fs: { delete: vi.fn(async () => {}) },
      path: {
        workspace: (userId: string) => userId,
        workspaceDatabase: (userId: string) => userId + '.db',
      },
      getServer: () => f.primary,
    });
    const signInAs = (id: string) => {
      Object.assign(f.app, {
        client: {
          post: () => ({ json: async () => login('new-token', id, true) }),
          extend: () => ({}),
        },
      });
      return new EmailLoginMutationHandler(f.app);
    };
    const count = async (table: 'accounts' | 'workspaces') =>
      (await f.database.selectFrom(table).selectAll().execute()).length;
    return { ...f, removedFiles, signInAs, count };
  }

  const credentials = {
    type: 'email.login' as const,
    server: 'server.example',
    email: 'test@example.invalid',
    password: 'not-a-real-password',
  };

  it('names the mismatched IDs without recording credentials', async () => {
    const f = await stuck();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    await expect(
      f.signInAs('account-2').handleMutation({
        ...credentials,
        accountId: 'account-1',
      })
    ).rejects.toThrow(/account-id-mismatch: saved account-1, server account-2/);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(
      /example\.invalid|not-a-real|token/
    );
  });

  it.each([
    ['its service is running', false],
    ['it failed to open', true],
  ])('removes the account when %s, then signs in', async (_, unopened) => {
    const f = await stuck();
    if (unopened) {
      f.app.getAccount('account-1')!.dispose();
      (f.app as unknown as { accounts: Map<string, unknown> }).accounts.clear();
      (
        f.app as unknown as { workspaces: Map<string, unknown> }
      ).workspaces.clear();
    }

    await new AccountLogoutMutationHandler(f.app).handleMutation({
      type: 'account.logout',
      accountId: 'account-1',
    });
    expect(await f.count('accounts')).toBe(0);
    expect(await f.count('workspaces')).toBe(0);
    expect(f.app.getAccount('account-1')).toBeNull();
    if (unopened) {
      expect(f.removedFiles).toHaveBeenCalledWith('member-account-1.db');
    }

    await f.signInAs('account-2').handleMutation(credentials);
    expect(f.app.getAccount('account-2')?.token).toBe('new-token');
  });

  it('still reports an account this device does not hold', async () => {
    const f = await stuck();
    await expect(
      new AccountLogoutMutationHandler(f.app).handleMutation({
        type: 'account.logout',
        accountId: 'missing',
      })
    ).rejects.toThrow(/not found/);
  });
});
