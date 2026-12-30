import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, SqliteDialect } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { WorkspaceBrowseQueryHandler } from '@colanode/client/handlers/queries/workspaces/workspace-browse';
import type { AppService } from '@colanode/client/services/app-service';
import { BrowseCache } from '@colanode/client/services/workspaces/browse-cache';
import { FileService } from '@colanode/client/services/workspaces/file-service';
import {
  accountWorkspacePaths,
  type WorkspaceService,
} from '@colanode/client/services/workspaces/workspace-service';
import { WebPathService } from '@colanode/web/services/path-service';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite'
) as typeof import('node:sqlite');
const databases: Kysely<WorkspaceDatabaseSchema>[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) await db.destroy();
});
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const buildTestDatabase = (sqlite: InstanceType<typeof DatabaseSync>) => {
  const database = new Kysely<WorkspaceDatabaseSchema>({
    dialect: new SqliteDialect({
      database: {
        prepare(sql: string) {
          const statement = sqlite.prepare(sql);
          return {
            reader: statement.columns().length > 0,
            iterate: (parameters: readonly unknown[]) =>
              statement.iterate(...(parameters as SQLInputValue[])),
            all: (parameters: readonly unknown[]) =>
              statement.all(...(parameters as SQLInputValue[])),
            run: (parameters: readonly unknown[]) =>
              statement.run(...(parameters as SQLInputValue[])),
          };
        },
        close() {
          sqlite.close();
        },
      },
    }),
  });
  databases.push(database);
  return database;
};

const setup = (extension: string, present: boolean) => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE nodes(id,type,parent_id,root_id,attributes,local_revision,server_revision,created_at,created_by,updated_at,updated_by);
    CREATE TABLE uploads(file_id PRIMARY KEY,status);
    CREATE TABLE local_files(id PRIMARY KEY,version,path,created_at,opened_at,download_status,download_progress,download_retries,download_completed_at,download_error_code,download_error_message);`);
  const now = new Date().toISOString();
  sqlite.prepare('INSERT INTO nodes VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
    'photo',
    'file',
    'record',
    'space',
    JSON.stringify({
      type: 'file',
      name: 'moment.png',
      subtype: 'image',
      extension,
      mimeType: 'image/png',
      status: 1,
      version: 'v1',
      size: png.length,
    }),
    '1',
    '1',
    now,
    'author',
    null,
    null
  );
  const originalPath = 'workspaces/viewer/files/photo' + extension;
  sqlite
    .prepare('INSERT INTO local_files VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run('photo', 'v1', originalPath, now, now, 2, 100, 0, now, null, null);
  const database = buildTestDatabase(sqlite);
  const bytes = new Map<string, Uint8Array>(
    present ? [[originalPath, png]] : []
  );
  const fs = {
    makeDirectory: vi.fn(async () => {}),
    exists: vi.fn(async (path: string) => bytes.has(path)),
    copy: vi.fn(async (from: string, to: string) => {
      bytes.set(to, bytes.get(from)!);
    }),
    delete: vi.fn(async (path: string) => {
      bytes.delete(path);
    }),
    listFiles: vi.fn(async (dir: string) =>
      [...bytes.keys()]
        .filter((path) => path.startsWith(dir + '/'))
        .map((path) => path.slice(dir.length + 1))
    ),
    url: vi.fn(async (path: string) =>
      bytes.has(path) ? 'blob:http://localhost/' + path : null
    ),
  };
  const addJob = vi.fn(async () => {});
  const app = { fs, path: new WebPathService(), jobs: { addJob } };
  const workspace = {
    userId: 'viewer',
    paths: accountWorkspacePaths(app.path, 'viewer'),
    workspaceId: 'space',
    accountId: 'account',
    database,
    account: { app },
  };
  const service = new FileService(workspace as unknown as WorkspaceService);
  return { service, database, bytes, addJob, originalPath, fs };
};

it('preserves pins and evicts the least recently opened body at the byte limit', async () => {
  const database = buildTestDatabase(new DatabaseSync(':memory:'));
  const cache = new BrowseCache(database);
  await cache.init();
  const text = 't'.repeat(5 * 1024 * 1024);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    for (const [id, opened] of [
      ['pin', 1],
      ['old', 2],
      ['recent', 3],
      ['new', 4],
    ] as const) {
      clock.mockReturnValue(opened);
      await cache.remember(
        {
          id,
          kind: 'page',
          mode: 'crdt',
          revision: '1',
          content: {
            type: 'rich_text',
            blocks: {
              paragraph: {
                id: 'paragraph',
                type: 'paragraph',
                parentId: id,
                index: 'a0',
                content: [{ type: 'text', text }],
              },
            },
          },
        },
        id
      );
      if (id === 'pin') expect(await cache.setPinned(id, true)).toBe(true);
    }
    expect((await cache.list()).map((entry) => entry.id)).toEqual([
      'pin',
      'new',
      'recent',
    ]);
    expect(await cache.getBody('old')).toBeUndefined();
    expect((await cache.getBody('pin'))?.pinned).toBe(true);
    await cache.forget('pin');
    expect(await cache.getBody('pin')).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

it('keeps verified Space pages offline and withholds previously cached conversation titles and bodies', async () => {
  const database = buildTestDatabase(new DatabaseSync(':memory:'));
  const cache = new BrowseCache(database);
  await cache.init();
  const body = {
    kind: 'page' as const,
    mode: 'crdt' as const,
    revision: '1',
    content: { type: 'rich_text' as const, blocks: {} },
  };
  await cache.remember({ ...body, id: 'legacy' }, 'Old conversation title');
  expect(await cache.setPinned('legacy', true)).toBe(true);
  expect((await cache.getBody('legacy'))?.pinned).toBe(true);
  await cache.remember(
    { ...body, id: 'ordinary', offlineAllowed: true },
    'Ordinary page'
  );
  expect(await cache.setPinned('ordinary', true, true)).toBe(true);
  expect(await cache.setPinned('legacy', true, true)).toBe(false);

  const workspace = {
    readOnDemand: true,
    requiresVerifiedOfflineBody: true,
    browseCache: cache,
    account: { client: {} },
  };
  const handler = new WorkspaceBrowseQueryHandler({
    getWorkspace: () => workspace,
  } as unknown as AppService);
  const read = {
    type: 'workspace.browse',
    userId: 'member',
    offline: true,
  } as const;
  expect(await handler.handleQuery({ ...read, operation: 'list' })).toEqual({
    kind: 'list',
    list: {
      items: [{ id: 'ordinary', name: 'Ordinary page', kind: 'page' }],
      nextCursor: null,
    },
  });
  expect(
    await handler.handleQuery({ ...read, operation: 'node', nodeId: 'legacy' })
  ).toEqual({ kind: 'unavailable' });
  expect(
    await handler.handleQuery({
      ...read,
      operation: 'body',
      nodeId: 'legacy',
      title: 'Old conversation title',
    })
  ).toEqual({ kind: 'unavailable' });
  expect(
    await handler.handleQuery({
      ...read,
      operation: 'body',
      nodeId: 'ordinary',
      title: 'Ordinary page',
    })
  ).toMatchObject({ kind: 'body', pinned: true, body: { id: 'ordinary' } });

  await cache.remember(
    { ...body, id: 'legacy', offlineAllowed: false },
    'Old conversation title'
  );
  expect(await cache.getBody('legacy')).toBeUndefined();
  expect((await cache.getBody('ordinary', true))?.pinned).toBe(true);
});

it('shows folder-only shared pages online without saving offline copies', async () => {
  const database = buildTestDatabase(new DatabaseSync(':memory:'));
  const cache = new BrowseCache(database);
  await cache.init();
  const folderPage = {
    id: 'folder-page',
    kind: 'page' as const,
    mode: 'shared' as const,
    revision: '1',
    content: { type: 'rich_text' as const, blocks: {} },
    offlineAllowed: false,
  };
  await cache.remember(
    { ...folderPage, offlineAllowed: true },
    'Previously directly shared'
  );
  expect(await cache.setPinned(folderPage.id, true, true)).toBe(true);
  const json = vi
    .fn()
    .mockResolvedValueOnce({ ...folderPage, folderShareOnly: true })
    .mockResolvedValueOnce(folderPage);
  const handler = new WorkspaceBrowseQueryHandler({
    getWorkspace: () => ({
      workspaceId: 'workspace',
      readOnDemand: true,
      chatEnabled: false,
      requiresVerifiedOfflineBody: true,
      browseCache: cache,
      account: {
        socket: { watchWorkspace: vi.fn() },
        client: { get: vi.fn(() => ({ json })) },
      },
    }),
  } as unknown as AppService);
  const input = {
    type: 'workspace.browse',
    userId: 'member',
    operation: 'body',
    nodeId: folderPage.id,
    title: 'Online share',
  } as const;

  expect(await handler.handleQuery(input)).toMatchObject({
    kind: 'body',
    pinned: false,
    body: { folderShareOnly: true, offlineAllowed: false },
  });
  expect(await cache.getBody(folderPage.id)).toBeUndefined();
  expect(await handler.handleQuery({ ...input, offline: true })).toEqual({
    kind: 'unavailable',
  });
  expect(await handler.handleQuery(input)).toEqual({ kind: 'denied' });
});

describe('native image cache lifecycle', () => {
  it('keeps an initially visible legacy Bridge image visible after cleanup and reopen', async () => {
    const { service, bytes, addJob } = setup('png', true);
    expect((await service.getLocalFile('photo', true))?.url).not.toBeNull();
    await service.cleanupFiles();
    expect((await service.getLocalFile('photo', true))?.url).not.toBeNull();
    expect(bytes.get('workspaces/viewer/files/photo.png')).toEqual(png);
    expect(addJob).not.toHaveBeenCalled();
  });

  it('recovers an already missing Completed image with one existing download job', async () => {
    const { service, database, bytes, addJob } = setup('png', false);
    const pending = await service.getLocalFile('photo', true);
    expect(pending?.path).toBe('workspaces/viewer/files/photo.png');
    expect(pending?.downloadStatus).toBe(0);
    expect(pending?.url).toBeNull();
    await service.getLocalFile('photo', true);
    expect(addJob).toHaveBeenCalledTimes(1);
    expect(addJob).toHaveBeenCalledWith({
      type: 'local.file.download',
      userId: 'viewer',
      fileId: 'photo',
    });
    // Complete the queued transfer with the same original bytes, then reopen.
    bytes.set(pending!.path, png);
    await database
      .updateTable('local_files')
      .set({ download_status: 2, download_progress: 100 })
      .where('id', '=', 'photo')
      .execute();
    await service.cleanupFiles();
    const recovered = await service.getLocalFile('photo', true);
    expect(recovered?.downloadStatus).toBe(2);
    expect(recovered?.url).not.toBeNull();
  });

  it('preserves canonical cache files and respects disabled auto-download', async () => {
    const { service, addJob, bytes } = setup('.png', true);
    await service.cleanupFiles();
    expect((await service.getLocalFile('photo', true))?.url).not.toBeNull();
    bytes.clear();
    await service.getLocalFile('photo', false);
    expect(addJob).not.toHaveBeenCalled();
  });

  it('preserves an in-flight legacy cache until the transfer completes', async () => {
    const { service, database, bytes, originalPath, fs } = setup('png', true);
    await database
      .updateTable('local_files')
      .set({ download_status: 1 })
      .where('id', '=', 'photo')
      .execute();
    await service.getLocalFile('photo', true);
    await service.cleanupFiles();
    expect(fs.copy).not.toHaveBeenCalled();
    expect(bytes.get(originalPath)).toEqual(png);
    await database
      .updateTable('local_files')
      .set({ download_status: 2 })
      .where('id', '=', 'photo')
      .execute();
    expect((await service.getLocalFile('photo', true))?.path).toBe(
      'workspaces/viewer/files/photo.png'
    );
    expect(bytes.get('workspaces/viewer/files/photo.png')).toEqual(png);
  });
});
