import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { Mediator } from '@colanode/client/handlers/mediator';
import { LocalFileDownloadJobHandler } from '@colanode/client/jobs/local-file-download';
import {
  parseStorageChoice,
  resolveStorageLimits,
  STANDARD_STORAGE_LIMITS,
} from '@colanode/client/lib/browser-storage';
import { eventBus } from '@colanode/client/lib/event-bus';
import type { AppService } from '@colanode/client/services/app-service';
import { BrowserStorageService } from '@colanode/client/services/browser-storage-service';
import { BrowseCache } from '@colanode/client/services/workspaces/browse-cache';
import { DocumentService } from '@colanode/client/services/workspaces/document-service';
import { FileService } from '@colanode/client/services/workspaces/file-service';
import { SyncService } from '@colanode/client/services/workspaces/sync-service';
import {
  accountWorkspacePaths,
  type WorkspaceService,
} from '@colanode/client/services/workspaces/workspace-service';
import { DownloadStatus, UploadStatus } from '@colanode/client/types';
import { FileStatus, type BrowserStoragePolicy } from '@colanode/core';
import { WebPathService } from '@colanode/web/services/path-service';

import { MockFileSystem } from './helpers/mock-file-system';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite'
) as typeof import('node:sqlite');

const MB = 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;
const unset: BrowserStoragePolicy = {
  text: { default: null, max: null },
  files: { default: null, max: null, keep: true, days: null },
};
const ago = (time: number) => new Date(Date.now() - time).toISOString();

const databases: Kysely<WorkspaceDatabaseSchema>[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) await db.destroy();
});

const openDatabase = async () => {
  const sqlite = new DatabaseSync(':memory:');
  const database = new Kysely<WorkspaceDatabaseSchema>({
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
  databases.push(database);
  await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  return database;
};

type TestApp = Awaited<ReturnType<typeof openApp>>;

const openApp = async () => {
  const fs = new MockFileSystem();
  const workspaces: WorkspaceService[] = [];
  const choices = new Map<string, string>();
  const app = {
    fs,
    path: new WebPathService(),
    meta: { type: 'web' },
    jobs: { addJob: vi.fn(async () => {}) },
    metadata: {
      get: async (_: string, key: string) =>
        choices.has(key) ? { value: choices.get(key) } : null,
    },
    getWorkspaces: () => workspaces,
    getWorkspace: (userId: string) =>
      workspaces.find((workspace) => workspace.userId === userId) ?? null,
    getAccount: () => workspaces[0]!.account,
  } as unknown as AppService;
  const mediator = new Mediator(app);
  Object.assign(app, { mediator, storage: new BrowserStorageService(app) });
  return { app, fs, choices, workspaces };
};

const openWorkspace = async (
  { app, fs, workspaces }: TestApp,
  userId: string,
  {
    domain = 'one.example.com',
    policy = unset as BrowserStoragePolicy | undefined,
  } = {}
) => {
  const database = await openDatabase();
  const bind = new Proxy({}, { get: () => () => {} });
  const workspace = {
    userId,
    workspaceId: 'workspace-' + userId,
    accountId: 'account-' + userId,
    workspace: { name: 'Workspace ' + userId },
    database,
    paths: accountWorkspacePaths(app.path, userId),
    syncOpenDocuments: true,
    readOnDemand: false,
    users: bind,
    collaborations: bind,
    nodes: bind,
    nodeInteractions: bind,
    nodeReactions: bind,
    account: {
      app,
      account: { email: userId + '@example.com' },
      server: {
        domain,
        isAvailable: true,
        server: { attributes: { browserStorage: policy } },
      },
    },
  } as unknown as WorkspaceService;
  const documents = new DocumentService(workspace);
  Object.assign(workspace, { documents });
  const synchronizer = new SyncService(workspace);
  const files = new FileService(workspace);
  Object.assign(workspace, { synchronizer, files });
  workspaces.push(workspace);

  const addPage = async (id: string, opened: number, bytes = 1000) => {
    const content = JSON.stringify({ type: 'rich_text', text: '' });
    await database
      .insertInto('documents')
      .values({
        id,
        content: content + ' '.repeat(bytes - content.length),
        local_revision: 1,
        server_revision: 1,
        created_at: ago(opened),
        created_by: userId,
        last_opened_at: ago(opened),
      } as never)
      .execute();
  };
  const queueEdit = (documentId: string) =>
    database
      .insertInto('mutations')
      .values({
        id: 'edit-' + documentId,
        type: 'document.update',
        data: JSON.stringify({ documentId }),
        created_at: ago(0),
        retries: 0,
      })
      .execute();
  const addFile = async (
    id: string,
    opened: number,
    {
      bytes = 1000,
      upload,
      status = FileStatus.Ready,
    }: { bytes?: number; upload?: UploadStatus; status?: FileStatus } = {}
  ) => {
    const path = app.path.workspaceFile(userId, id, '.png');
    await database
      .insertInto('nodes')
      .values({
        id,
        root_id: 'space',
        attributes: JSON.stringify({
          type: 'file',
          subtype: 'image',
          parentId: 'page',
          name: id,
          originalName: id,
          extension: '.png',
          mimeType: 'image/png',
          size: bytes,
          status,
          version: '1',
        }),
        local_revision: '1',
        server_revision: '1',
        created_at: ago(opened),
        created_by: userId,
      } as never)
      .execute();
    await database
      .insertInto('local_files')
      .values({
        id,
        version: '1',
        path,
        created_at: ago(opened),
        opened_at: ago(opened),
        download_status: DownloadStatus.Completed,
        download_progress: 100,
        download_retries: 0,
      })
      .execute();
    if (upload !== undefined)
      await database
        .insertInto('uploads')
        .values({
          file_id: id,
          status: upload,
          progress: 0,
          retries: 0,
          created_at: ago(opened),
        })
        .execute();
    await fs.writeFile(path, new Uint8Array(bytes));
  };
  const pages = async () =>
    (
      await database
        .selectFrom('documents')
        .select('id')
        .orderBy('id')
        .execute()
    ).map(({ id }) => id);
  const stored = async () => {
    const rows = await database
      .selectFrom('local_files')
      .select(['id', 'path'])
      .orderBy('id')
      .execute();
    // The row and its bytes stay or go together.
    expect(
      (await fs.listFiles(app.path.workspaceFiles(userId))).sort()
    ).toEqual(rows.map(({ id }) => id + '.png').sort());
    return rows.map(({ id }) => id);
  };
  return { workspace, database, addPage, queueEdit, addFile, pages, stored };
};

const clear = async ({ app }: TestApp) => {
  app.storage.startClear();
  await vi.waitFor(async () =>
    expect((await app.storage.getUsage()).clearing).toBe(false)
  );
  return (await app.storage.getUsage()).lastClear!;
};

describe('the amounts that apply', () => {
  it('stay as they were on a server that does not set them, or sets nothing', () => {
    expect(resolveStorageLimits(undefined, {})).toEqual(
      STANDARD_STORAGE_LIMITS
    );
    expect(
      resolveStorageLimits(undefined, { textBytes: 900 * MB, fileBytes: 0 })
    ).toEqual(STANDARD_STORAGE_LIMITS);
    expect(resolveStorageLimits(unset, {})).toEqual(STANDARD_STORAGE_LIMITS);
    expect(STANDARD_STORAGE_LIMITS).toEqual({
      text: { bytes: 32 * MB, pages: 128 },
      files: { keep: true, bytes: null, days: 7 },
    });
  });

  it('follow the choice up to the maximum, and the choice again when the maximum rises', () => {
    const choice = { textBytes: 512 * MB, fileBytes: 5000 * MB };
    const withMax = (text: number | null, files: number | null) =>
      resolveStorageLimits(
        {
          text: { default: 16 * MB, max: text },
          files: { ...unset.files, max: files },
        },
        choice
      );
    expect(withMax(null, null).text).toEqual({ bytes: 512 * MB, pages: null });
    expect(withMax(64 * MB, 100 * MB)).toMatchObject({
      text: { bytes: 64 * MB },
      files: { bytes: 100 * MB },
    });
    expect(withMax(1024 * MB, 9000 * MB)).toMatchObject({
      text: { bytes: 512 * MB },
      files: { bytes: 5000 * MB },
    });
  });

  it('put a maximum below the standard, and let the server or the person keep no attachments', () => {
    const low = resolveStorageLimits(
      {
        text: { default: null, max: 8 * MB },
        files: { ...unset.files, max: 50 * MB, days: 2 },
      },
      {}
    );
    expect(low).toEqual({
      text: { bytes: 8 * MB, pages: 128 },
      files: { keep: true, bytes: 50 * MB, days: 2 },
    });
    expect(resolveStorageLimits(unset, { fileBytes: 0 }).files.keep).toBe(
      false
    );
    expect(
      resolveStorageLimits(
        { ...unset, files: { ...unset.files, keep: false } },
        { fileBytes: 500 * MB }
      ).files.keep
    ).toBe(false);
  });

  it('ignore a damaged choice', () => {
    expect(parseStorageChoice('nonsense')).toEqual({});
    expect(parseStorageChoice({ textBytes: -1, fileBytes: 5 })).toEqual({
      fileBytes: 5,
    });
  });

  it('are the choice for the server of each workspace', async () => {
    const test = await openApp();
    const one = await openWorkspace(test, 'one');
    const other = await openWorkspace(test, 'other', {
      domain: 'two.example.com',
    });
    const old = await openWorkspace(test, 'old', {
      domain: 'old.example.com',
      policy: undefined,
    });
    test.choices.set('one.example.com', '{"textBytes":' + 64 * MB + '}');
    test.choices.set('two.example.com', '{broken');
    test.choices.set('old.example.com', '{"textBytes":' + 64 * MB + '}');
    const limitsOf = ({ workspace }: typeof one) =>
      test.app.storage.getLimits(workspace);
    expect((await limitsOf(one)).text.bytes).toBe(64 * MB);
    expect(await limitsOf(other)).toEqual(STANDARD_STORAGE_LIMITS);
    // The test server above always has a policy, so this one is given none.
    old.workspace.account.server.server.attributes.browserStorage = undefined;
    expect(await limitsOf(old)).toEqual(STANDARD_STORAGE_LIMITS);
  });
});

describe('page text', () => {
  it('goes by the amount alone once one is chosen, the pages opened longest ago first', async () => {
    const test = await openApp();
    const { workspace, addPage, pages } = await openWorkspace(test, 'one');
    for (let i = 0; i < 140; i++)
      await addPage('p' + String(i).padStart(3, '0'), (i + 1) * 1000);
    await workspace.synchronizer.trimDocumentCache({
      bytes: 32 * MB,
      pages: null,
    });
    expect(await pages()).toHaveLength(140);
    await workspace.synchronizer.trimDocumentCache({
      bytes: 10_500,
      pages: null,
    });
    expect(await pages()).toEqual(
      Array.from({ length: 10 }, (_, i) => 'p' + String(i).padStart(3, '0'))
    );
  });

  it('stays at 128 pages without a choice', async () => {
    const test = await openApp();
    const { workspace, addPage, pages } = await openWorkspace(test, 'one');
    for (let i = 0; i < 140; i++) await addPage('p' + i, (i + 1) * 1000);
    await workspace.synchronizer.trimDocumentCache();
    expect(await pages()).toHaveLength(128);
  });

  it('is never removed while an edit is unsent or unstored, or the page is open', async () => {
    const test = await openApp();
    const { workspace, addPage, queueEdit, pages } = await openWorkspace(
      test,
      'one'
    );
    for (const id of ['unsent', 'unstored', 'open', 'done'])
      await addPage(id, 9 * DAY);
    await queueEdit('unsent');
    // Storing fails: there is no such node to edit.
    vi.spyOn(
      workspace.documents as unknown as { storeUpdate: () => Promise<void> },
      'storeUpdate'
    ).mockRejectedValueOnce(new Error('The disk is full'));
    await expect(
      workspace.documents.updateDocument('unstored', new Uint8Array())
    ).rejects.toThrow('full');
    const opened = (
      workspace.synchronizer as unknown as {
        openDocuments: Map<string, object>;
      }
    ).openDocuments;
    opened.set('open', {});

    await workspace.synchronizer.trimDocumentCache({ bytes: 1, pages: null });
    expect(await pages()).toEqual(['open', 'unsent', 'unstored']);
    expect(await clear(test)).toMatchObject({ unsentPages: 2, openPages: 1 });
    expect(await pages()).toEqual(['open', 'unsent', 'unstored']);

    // Closing a page is enough to look at it again.
    opened.clear();
    await workspace.synchronizer.trimDocumentCache({ bytes: 1, pages: null });
    expect(await pages()).toEqual(['unsent', 'unstored']);
  });
});

describe('attachments', () => {
  const limits = STANDARD_STORAGE_LIMITS.files;

  it('stay while the server does not have them, whatever the limit and even when cleared', async () => {
    const test = await openApp();
    const { workspace, addFile, stored } = await openWorkspace(test, 'one');
    await addFile('waiting', 30 * DAY, { upload: UploadStatus.Pending });
    await addFile('sending', 30 * DAY, { upload: UploadStatus.Uploading });
    await addFile('failed', 30 * DAY, { upload: UploadStatus.Failed });
    await addFile('unlisted', 30 * DAY, { status: FileStatus.Pending });
    await addFile('sent', 30 * DAY, { upload: UploadStatus.Completed });
    const unsent = ['failed', 'sending', 'unlisted', 'waiting'];
    await workspace.files.cleanupFiles(limits);
    expect(await stored()).toEqual(unsent);
    await workspace.files.cleanupFiles({ keep: false, bytes: 0, days: 1 });
    expect(await stored()).toEqual(unsent);
    expect(await clear(test)).toMatchObject({ unsentFiles: 4, openFiles: 0 });
    expect(await stored()).toEqual(unsent);
  });

  it('go down to a lowered total, the ones opened longest ago first, without the ones on screen', async () => {
    const test = await openApp();
    const { workspace, addFile, stored } = await openWorkspace(test, 'one');
    await addFile('a-open', 5 * DAY);
    await addFile('b-old', 4 * DAY);
    await addFile('c-recent', 3 * DAY);
    await addFile('d-now', 0);
    await workspace.files.cleanupFiles(limits);
    expect(await stored()).toHaveLength(4);
    const isOpen = (id: string) => id === 'a-open';
    await workspace.files.cleanupFiles({ ...limits, bytes: 3000 }, isOpen);
    expect(await stored()).toEqual(['a-open', 'c-recent', 'd-now']);
    await workspace.files.cleanupFiles({ ...limits, bytes: 1 }, isOpen);
    expect(await stored()).toEqual(['a-open', 'd-now']);
    await workspace.files.cleanupFiles({ ...limits, days: 2 });
    expect(await stored()).toEqual(['d-now']);
  });

  it('are shown without being stored when they are not kept', async () => {
    const test = await openApp();
    const { workspace, database, addFile } = await openWorkspace(test, 'one', {
      policy: { ...unset, files: { ...unset.files, keep: false } },
    });
    await addFile('photo', 0);
    const path = test.app.path.workspaceFile('one', 'photo', '.png');
    await test.fs.delete(path);
    await database
      .updateTable('local_files')
      .set({ download_status: DownloadStatus.Pending })
      .execute();
    Object.assign(workspace.account, {
      client: {
        get: async (
          _: string,
          options: { onDownloadProgress: (progress: object) => void }
        ) => {
          options.onDownloadProgress({ percent: 1 });
          return new Response(new Uint8Array(1000));
        },
      },
    });
    // Looking for the bytes on the disk takes longer than knowing they are held.
    vi.spyOn(test.fs, 'url').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return null;
    });
    const shown: DownloadStatus[] = [];
    const subscription = eventBus.subscribe((event) => {
      if (event.type === 'local.file.updated')
        shown.push(event.localFile.downloadStatus);
    });
    const create = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:photo');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue();
    try {
      await new LocalFileDownloadJobHandler(test.app).handleJob({
        type: 'local.file.download',
        userId: 'one',
        fileId: 'photo',
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(shown.at(-1)).toBe(DownloadStatus.Completed);
      expect(await workspace.files.getLocalFile('photo', true)).toMatchObject({
        downloadStatus: DownloadStatus.Completed,
        url: 'blob:photo',
      });
      expect(await test.fs.exists(path)).toBe(false);
      expect(create).toHaveBeenCalledOnce();

      await database
        .updateTable('local_files')
        .set({ opened_at: ago(DAY / 24) })
        .execute();
      const none = { ...limits, keep: false };
      await workspace.files.cleanupFiles(none, () => true);
      expect(revoke).not.toHaveBeenCalled();
      await workspace.files.cleanupFiles(none);
      expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:photo');
      expect(
        await database.selectFrom('local_files').selectAll().execute()
      ).toEqual([]);
    } finally {
      eventBus.unsubscribe(subscription);
      create.mockRestore();
      revoke.mockRestore();
    }
  });
});

describe('removing what is kept', () => {
  let test: TestApp;
  beforeEach(async () => {
    test = await openApp();
  });

  it('covers every workspace and account, and reports what it measured', async () => {
    const one = await openWorkspace(test, 'one');
    const two = await openWorkspace(test, 'two', { domain: 'two.example.com' });
    for (const { addPage, addFile } of [one, two]) {
      await addPage('page', DAY, 300_000);
      await addFile('photo', DAY, { bytes: 50_000 });
    }
    const before = await test.app.storage.getUsage();
    expect(before.workspaces).toMatchObject([
      {
        name: 'Workspace one',
        email: 'one@example.com',
        server: 'one.example.com',
        text: { bytes: 300_000, pages: 1 },
        files: { bytes: 50_000, files: 1 },
      },
      { name: 'Workspace two', server: 'two.example.com' },
    ]);
    const result = await clear(test);
    expect(result).toMatchObject({
      unsentPages: 0,
      openPages: 0,
      unsentFiles: 0,
      openFiles: 0,
      failedWorkspaces: 0,
    });
    // The room in the database files is given back too, but for the last page
    // of the table.
    expect(result.freedBytes).toBeGreaterThanOrEqual(690_000);
    for (const { pages, stored, database } of [one, two]) {
      expect(await pages()).toEqual([]);
      expect(await stored()).toEqual([]);
      // Lists and search still have the titles.
      expect(
        await database.selectFrom('nodes').select('id').execute()
      ).toHaveLength(1);
    }
  });

  it('leaves an attachment that another tab shows', async () => {
    const one = await openWorkspace(test, 'one');
    const two = await openWorkspace(test, 'two');
    await one.addFile('photo', DAY);
    await two.addFile('photo', DAY);
    const query = (userId: string) =>
      ({ type: 'local.file.get', userId, fileId: 'photo' }) as const;
    await test.app.mediator.executeQueryAndSubscribe(
      'key',
      'other-tab',
      query('two')
    );
    expect(await clear(test)).toMatchObject({ openFiles: 1 });
    expect(await one.stored()).toEqual([]);
    expect(await two.stored()).toEqual(['photo']);
    test.app.mediator.unsubscribeQuery('key', 'other-tab');
    expect(await clear(test)).toMatchObject({ openFiles: 0 });
    expect(await two.stored()).toEqual([]);
  });

  it('goes on with the other workspaces when one fails', async () => {
    const one = await openWorkspace(test, 'one');
    const two = await openWorkspace(test, 'two');
    await two.addPage('page', DAY);
    vi.spyOn(one.workspace.files, 'clearFiles').mockRejectedValue(
      new Error('locked')
    );
    expect(await clear(test)).toMatchObject({ failedWorkspaces: 1 });
    expect(await two.pages()).toEqual([]);
  });

  it('empties the bodies kept for reading on demand, by the chosen amount before that', async () => {
    const { database } = await openWorkspace(test, 'one');
    let limits = STANDARD_STORAGE_LIMITS.text;
    const cache = new BrowseCache(database, async () => limits);
    await cache.init();
    const remember = (id: string) =>
      cache.remember(
        {
          id,
          kind: 'page',
          mode: 'crdt',
          revision: '1',
          content: { type: 'rich_text', blocks: {} },
        },
        id
      );
    limits = { bytes: MB, pages: null };
    for (let i = 0; i < 150; i++) await remember('p' + i);
    expect((await cache.measure()).pages).toBe(150);
    limits = STANDARD_STORAGE_LIMITS.text;
    await remember('last');
    expect((await cache.measure()).pages).toBeLessThan(150);
    await cache.clear();
    expect(await cache.measure()).toEqual({ bytes: 0, pages: 0 });
  });
});
