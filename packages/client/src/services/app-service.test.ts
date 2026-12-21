import { describe, expect, it } from 'vitest';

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
  writable.initAccount = start;
  writable.initWorkspace = start;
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
