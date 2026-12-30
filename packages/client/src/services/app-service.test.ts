import { describe, expect, it, vi } from 'vitest';
import {
  DummyDriver,
  Kysely,
  Migrator,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from 'kysely';

import { eventBus } from '@colanode/client/lib/event-bus';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { WorkspaceListQueryHandler } from '@colanode/client/handlers/queries/workspaces/workspace-list';
import { AccountListQueryHandler } from '@colanode/client/handlers/queries/accounts/accounts-list';
import { SelectWorkspace } from '@colanode/client/databases/app';

import { AppService, AppStartupFailure } from './app-service';

// Startup used to initialize accounts and workspaces in a plain loop with no
// handling of failures, so one bad entry threw out of init() and the app
// showed its startup error screen. A single unusable workspace kept every
// healthy account out of the app.

type Row = { id: string; user_id: string; fails: boolean };

/** Stands in for the two tables startup reads. */
const buildApp = (
  rows: { accounts?: Row[]; workspaces?: Row[]; readFails?: boolean },
  started: string[]
): AppService => {
  const app = Object.create(AppService.prototype) as AppService;
  const writable = app as unknown as Record<string, unknown>;

  writable.database = {
    selectFrom: (table: 'accounts' | 'workspaces') => ({
      selectAll: () => ({
        execute: async () => {
          if (rows.readFails) {
            throw new Error('database is unreadable');
          }
          return table === 'accounts'
            ? (rows.accounts ?? [])
            : (rows.workspaces ?? []);
        },
      }),
    }),
  };

  // Accounts reach initAccount already mapped, so the id is what both steps
  // have in common.
  const failing = new Set(
    [...(rows.accounts ?? []), ...(rows.workspaces ?? [])]
      .filter((entry) => entry.fails)
      .map((entry) => entry.id)
  );
  const start = async (entry: { id: string }) => {
    if (failing.has(entry.id)) {
      throw new Error(`cannot start ${entry.id}`);
    }
    started.push(entry.id);
  };
  const accounts = new Map();
  const workspaces = new Map();
  writable.accounts = accounts;
  writable.workspaces = workspaces;
  writable.adopted = new Set();
  writable.initAccount = async (entry: { id: string }) => {
    await start(entry);
    accounts.set(entry.id, entry);
  };
  writable.initWorkspace = async (entry: Row) => {
    await start(entry);
    workspaces.set(entry.user_id, entry);
  };
  writable.migrate = async () => undefined;
  writable.initServers = async () => undefined;
  writable.initJobSchedules = async () => undefined;
  writable.fs = { makeDirectory: async () => undefined };
  writable.path = { temp: 'test' };
  writable.jobs = { init: async () => undefined };
  writable.meta = { type: 'web' };
  return app;
};

const row = (id: string, fails = false): Row => ({ id, user_id: id, fails });

/** Reaches the private startup steps the way init() does. */
const startWorkspaces = (app: AppService): Promise<void> =>
  (app as unknown as { initWorkspaces: () => Promise<void> }).initWorkspaces();

const startAccounts = (app: AppService): Promise<void> =>
  (app as unknown as { initAccounts: () => Promise<void> }).initAccounts();

describe('starting the workspaces held on this device', () => {
  it('opens the healthy ones when another fails', async () => {
    const started: string[] = [];
    const app = buildApp(
      { workspaces: [row('a'), row('bad', true), row('c')] },
      started
    );

    await startWorkspaces(app);

    expect(started).toEqual(['a', 'c']);
  });

  it('reports a fault when every workspace fails', async () => {
    const app = buildApp(
      { workspaces: [row('bad', true), row('worse', true)] },
      []
    );

    await expect(startWorkspaces(app)).rejects.toBeInstanceOf(
      AppStartupFailure
    );
  });

  it('treats a device with no workspace as healthy, not as a fault', async () => {
    const app = buildApp({ workspaces: [] }, []);

    await expect(startWorkspaces(app)).resolves.toBeUndefined();
  });

  it('lets a failure to read the table through', async () => {
    const app = buildApp({ readFails: true }, []);

    const error = await startWorkspaces(app).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AppStartupFailure);
    expect((error as Error).message).toMatch(/unreadable/);
  });
});

describe('starting the accounts held on this device', () => {
  it('opens the healthy ones when another fails', async () => {
    const started: string[] = [];
    const app = buildApp({ accounts: [row('bad', true), row('a')] }, started);

    await startAccounts(app);

    expect(started).toEqual(['a']);
  });

  it('reports a fault when every account fails', async () => {
    const app = buildApp({ accounts: [row('bad', true)] }, []);

    await expect(startAccounts(app)).rejects.toBeInstanceOf(AppStartupFailure);
  });
});

describe('partial startup and retry', () => {
  it('starts an account with no open workspaces while another account and its saved workspace fail', async () => {
    const started: string[] = [];
    const app = buildApp(
      {
        accounts: [row('bad', true), row('healthy')],
        workspaces: [{ ...row('old', true), account_id: 'bad' } as Row],
      },
      started
    );
    await app.init();
    expect(started).toEqual(['healthy']);
    expect(
      (
        await new AccountListQueryHandler(app).handleQuery({
          type: 'account.list',
        })
      ).map(({ id, localAvailable }) => [id, localAvailable])
    ).toEqual([
      ['bad', false],
      ['healthy', true],
    ]);
    const list = new WorkspaceListQueryHandler(app);
    const rows = await list.handleQuery();
    expect(
      rows.map(({ userId, localAvailable }) => [userId, localAvailable])
    ).toEqual([['old', false]]);
    const recovered = await list.checkForChanges(
      {
        type: 'workspace.updated',
        workspace: { ...rows[0]!, localAvailable: undefined },
      },
      { type: 'workspace.list' },
      rows
    );
    expect(recovered).toMatchObject({
      hasChanges: true,
      result: [{ userId: 'old', localAvailable: true }],
    });
  });

  it('leaves a healthy account usable when its only workspace cannot open', async () => {
    const app = buildApp(
      { accounts: [row('a')], workspaces: [row('bad', true)] },
      []
    );
    await expect(app.init()).resolves.toBeUndefined();
    expect(app.getAccounts()).toHaveLength(1);
  });

  it('cleans up failed workspace service attempts without deleting saved data, including migration failures', async () => {
    const app = Object.create(AppService.prototype) as AppService;
    const fields = app as unknown as Record<string, unknown>;
    const database = new Kysely({
      dialect: {
        createAdapter: () => new SqliteAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new SqliteIntrospector(db),
        createQueryCompiler: () => new SqliteQueryCompiler(),
      },
    });
    vi.spyOn(database, 'destroy').mockResolvedValue(undefined);
    const removeDatabase = vi.fn();
    const removeFiles = vi.fn();
    Object.assign(fields, {
      accounts: new Map([
        [
          'account',
          { app, id: 'account', server: { server: { attributes: {} } } },
        ],
      ]),
      workspaces: new Map(),
      workspaceInitializations: new Map(),
      kysely: { build: () => database, delete: removeDatabase },
      path: {
        workspace: () => 'saved',
        workspaceDatabase: () => 'saved.db',
        workspaceFiles: () => 'saved-files',
      },
      meta: { type: 'web' },
      fs: { delete: removeFiles },
    });
    const row = {
      user_id: 'user',
      workspace_id: 'workspace',
      account_id: 'account',
    } as SelectWorkspace;
    const subscribe = vi.spyOn(eventBus, 'subscribe');
    const unsubscribe = vi.spyOn(eventBus, 'unsubscribe');
    const migration = vi
      .spyOn(Migrator.prototype, 'migrateToLatest')
      .mockResolvedValue({ error: new Error('migration failed') });
    try {
      const outcomes = await Promise.allSettled([
        app.initWorkspace(row),
        app.initWorkspace(row),
      ]);
      expect(outcomes.map((result) => result.status)).toEqual([
        'rejected',
        'rejected',
      ]);
      expect(database.destroy).toHaveBeenCalledTimes(1);
      await expect(app.initWorkspace(row)).rejects.toThrow('migration failed');
      expect(database.destroy).toHaveBeenCalledTimes(2);
      expect(subscribe).toHaveBeenCalledTimes(4);
      expect(unsubscribe).toHaveBeenCalledTimes(4);
      expect(app.getWorkspace('user')).toBeNull();
      expect(removeDatabase).not.toHaveBeenCalled();
      expect(removeFiles).not.toHaveBeenCalled();
      const init = vi
        .spyOn(WorkspaceService.prototype, 'init')
        .mockResolvedValue(undefined);
      try {
        const workspace = await app.initWorkspace(row);
        expect(app.getWorkspace('user')).toBe(workspace);
        expect(await app.initWorkspace(row)).toBe(workspace);
        await workspace.dispose();
      } finally {
        init.mockRestore();
      }
    } finally {
      migration.mockRestore();
      subscribe.mockRestore();
      unsubscribe.mockRestore();
    }
  });
});
