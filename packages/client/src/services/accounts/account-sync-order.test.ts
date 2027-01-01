import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { AccountService } from './account-service';
import { AccountSessions } from './account-sessions';
import { appDatabaseMigrations } from '../../databases/app/migrations';
import type {
  AppDatabaseSchema,
  SelectWorkspace,
} from '../../databases/app/schema';
import { workspaceDatabaseMigrations } from '../../databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '../../databases/workspace/schema';
import { SpaceInvitationAcceptHandler } from '../../handlers/mutations/accounts/page-invitation-accept';
import { AuthMutationHandlerBase } from '../../handlers/mutations/auth/base';
import { WorkspaceCreateMutationHandler } from '../../handlers/mutations/workspaces/workspace-create';
import { eventBus } from '../../lib/event-bus';
import { mapAccount, mapWorkspace } from '../../lib/mappers';
import type { AppService } from '../app-service';
import type { ServerService } from '../server-service';

vi.mock('./account-socket', () => ({
  AccountSocket: class {
    checkConnection() {}
    reconnect() {}
    close() {}
    dispose() {}
  },
}));

const at = '2026-01-01T00:00:00.000Z';
const accountId = 'account-1';
const profile = { id: accountId, name: 'Test', email: 'test@example.invalid' };
const output = (name: string) => ({
  id: name,
  name,
  status: 1,
  user: { id: `${name}-user`, accountId, role: 'owner' as const },
});
const answer = (...names: string[]) => ({
  account: profile,
  workspaces: names.map(output),
});

const open = <T>(file: string) => {
  const sqlite = new DatabaseSync(file);
  // Each migration would otherwise wait for the disk, which takes seconds when
  // the disk is busy. Nothing here checks what a power cut leaves.
  sqlite.exec('PRAGMA synchronous = OFF');
  return new Kysely<T>({
    dialect: new SqliteDialect({
      database: {
        prepare(sql) {
          const statement = sqlite.prepare(sql);
          return {
            reader: statement.columns().length > 0,
            run: (args) => statement.run(...(args as SQLInputValue[])),
            all: (args) => statement.all(...(args as SQLInputValue[])),
            iterate: (args) => statement.iterate(...(args as SQLInputValue[])),
          };
        },
        close: () => sqlite.close(),
      },
    }),
  });
};

class SignIn extends AuthMutationHandlerBase {
  public start() {
    const revision = this.captureSessionRevision();
    return (token: string, names: string[], server: ServerService) =>
      this.handleLoginSuccess(
        { type: 'success', token, deviceId: token, ...answer(...names) },
        server,
        revision
      );
  }

  public startRestore(account: AccountService) {
    const revision = this.captureSessionRevision();
    return (token: string, names: string[]) =>
      this.handleRestoreSession(
        account,
        { type: 'success', token, deviceId: token, ...answer(...names) },
        revision
      );
  }
}

/** One signed-in account whose workspaces are real files on this disk. */
async function device(keepOpen: boolean) {
  const root = await mkdtemp(path.join(tmpdir(), 'account-sync-'));
  const database = open<AppDatabaseSchema>(':memory:');
  const migration = await new Migrator({
    db: database,
    provider: { getMigrations: async () => appDatabaseMigrations },
  }).migrateToLatest();
  if (migration.error) throw migration.error;
  await database
    .insertInto('accounts')
    .values({
      ...profile,
      server: 'server.example',
      token: 'token',
      device_id: 'device',
      created_at: at,
    })
    .execute();

  const files = (userId: string) => path.join(root, userId);
  const databaseFile = (userId: string) => path.join(root, `${userId}.db`);
  const remove = vi.fn(async (target: string) =>
    rm(target, { recursive: true, force: true })
  );
  const opened = new Map<string, unknown>();
  const syncs: ((value: ReturnType<typeof answer>) => void)[] = [];
  const server = {
    domain: 'server.example',
    httpBaseUrl: 'http://example.invalid',
    isAvailable: true,
  } as ServerService;
  let account: AccountService;
  const app = {
    accountSessions: new AccountSessions(),
    database,
    client: {
      extend: () => ({
        post: (url: string, options?: { json?: { name?: string } }) => ({
          json: () =>
            url === 'v1/accounts/sync'
              ? new Promise((resolve) => syncs.push(resolve))
              : Promise.resolve(
                  url === 'v1/workspaces'
                    ? output(options!.json!.name!)
                    : { workspaceId: 'joined', spaceId: 'space' }
                ),
        }),
      }),
    },
    jobs: {
      triggerJobSchedule: vi.fn(),
      removeJobSchedule: async () => undefined,
    },
    path: { workspaceDatabase: databaseFile, workspace: files },
    kysely: { delete: remove },
    fs: { delete: remove },
    getAccount: () => account,
    getWorkspace: (userId: string) => opened.get(userId),
    getWorkspaces: () => [...opened.values()],
    initWorkspace: async (row: SelectWorkspace) => {
      const userId = row.user_id;
      if (!keepOpen || opened.has(userId)) return;
      opened.set(userId, {
        userId,
        accountId,
        updateWorkspace: () => undefined,
        mutations: { schedulePending: async () => undefined },
        delete: async () => {
          await remove(databaseFile(userId));
          await remove(files(userId));
          await database
            .deleteFrom('workspaces')
            .where('user_id', '=', userId)
            .execute();
          opened.delete(userId);
          eventBus.publish({
            type: 'workspace.deleted',
            workspace: mapWorkspace(row),
          });
        },
      });
    },
  } as unknown as AppService;
  account = new AccountService(
    mapAccount(
      await database
        .selectFrom('accounts')
        .selectAll()
        .executeTakeFirstOrThrow()
    ),
    server,
    app
  );
  onTestFinished(async () => {
    account.dispose();
    await database.destroy();
    await rm(root, { recursive: true, force: true });
  });

  return {
    app,
    account,
    server,
    remove,
    signIn: new SignIn(app),
    /** Starts a sync and returns how to answer it. */
    startSync: () => {
      const index = syncs.length;
      const done = account.sync();
      return async (...names: string[]) => {
        syncs[index]!(answer(...names));
        await done;
      };
    },
    answerLast: (...names: string[]) => syncs.at(-1)!(answer(...names)),
    pending: () => syncs.length,
    create: (name: string) =>
      new WorkspaceCreateMutationHandler(app).handleMutation({
        type: 'workspace.create',
        accountId,
        name,
        description: '',
        avatar: null,
      }),
    /** Leaves one edit and one attachment that were never sent. */
    write: async (name: string) => {
      const userId = `${name}-user`;
      const workspace = open<WorkspaceDatabaseSchema>(databaseFile(userId));
      const migrated = await new Migrator({
        db: workspace,
        provider: { getMigrations: async () => workspaceDatabaseMigrations },
      }).migrateToLatest();
      if (migrated.error) throw migrated.error;
      await workspace
        .insertInto('mutations')
        .values({
          id: 'edit',
          type: 'node.update',
          data: 'unsent edit',
          created_at: at,
          retries: 0,
        })
        .execute();
      await workspace.destroy();
      await mkdir(files(userId));
      await writeFile(path.join(files(userId), 'attachment'), 'unsent file');
    },
    held: async (name: string) => {
      const userId = `${name}-user`;
      const row = await database
        .selectFrom('workspaces')
        .select('user_id')
        .where('user_id', '=', userId)
        .executeTakeFirst();
      let edit: string | undefined;
      if (existsSync(databaseFile(userId))) {
        const workspace = open<WorkspaceDatabaseSchema>(databaseFile(userId));
        edit = (
          await workspace
            .selectFrom('mutations')
            .select('data')
            .executeTakeFirst()
        )?.data;
        await workspace.destroy();
      }
      const attachment = path.join(files(userId), 'attachment');
      return {
        row: !!row,
        edit,
        file: existsSync(attachment)
          ? await readFile(attachment, 'utf8')
          : undefined,
      };
    },
  };
}

const everything = { row: true, edit: 'unsent edit', file: 'unsent file' };
const nothing = { row: false, edit: undefined, file: undefined };

describe.each([
  ['open', true],
  ['not open', false],
])('a workspace that is %s on this device', (_, keepOpen) => {
  let f: Awaited<ReturnType<typeof device>>;
  beforeEach(async () => {
    f = await device(keepOpen);
  });

  it('stays when it was created while a sync was waiting', async () => {
    const finish = f.startSync();
    await f.create('new');
    await f.write('new');
    await finish();
    expect(await f.held('new')).toEqual(everything);

    await f.startSync()('new');
    expect(await f.held('new')).toEqual(everything);
  });

  it('stays when an invitation was accepted while a sync was waiting', async () => {
    const finish = f.startSync();
    const accepting = new SpaceInvitationAcceptHandler(f.app).handleMutation({
      type: 'space.invitation.accept',
      accountId,
      server: 'server.example',
      token: 'synthetic',
    });
    await vi.waitFor(() => expect(f.pending()).toBe(2));
    f.answerLast('joined');
    await accepting;
    await f.write('joined');
    await finish();
    expect(await f.held('joined')).toEqual(everything);
  });

  it('stays when a newer sync already found the person in it again', async () => {
    await f.create('back');
    await f.write('back');
    const older = f.startSync();
    const newer = f.startSync();
    await newer('back');
    await older();
    expect(await f.held('back')).toEqual(everything);
  });

  it('stays when it was created while a sign-in was waiting', async () => {
    const finish = f.signIn.start();
    await f.create('new');
    await f.write('new');
    await finish('second-token', [], f.server);
    expect(await f.held('new')).toEqual(everything);
  });

  it('stays when an old answer arrives after signing in again', async () => {
    await f.create('kept');
    await f.write('kept');
    const older = f.startSync();
    await f.account.requireReauthentication('token');
    await f.signIn.startRestore(f.account)('resumed-token', ['kept']);
    await older();
    expect(await f.held('kept')).toEqual(everything);
  });

  it('leaves with its data once a later answer no longer has it', async () => {
    const finish = f.startSync();
    await f.create('left');
    await f.write('left');
    await finish();

    // The first attempt fails, as when another tab still holds the file.
    f.remove.mockRejectedValueOnce(new Error('in use'));
    await f.startSync()();
    expect(await f.held('left')).toEqual(everything);

    await f.startSync()();
    expect(await f.held('left')).toEqual(nothing);
  });

  it('leaves when signing in again shows it is gone', async () => {
    await f.create('left');
    await f.write('left');
    await f.signIn.start()('second-token', [], f.server);
    expect(await f.held('left')).toEqual(nothing);
  });
});
