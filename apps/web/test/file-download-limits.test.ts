import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import ky from 'ky';
import { Kysely, SqliteDialect } from 'kysely';
import { afterEach, expect, it, vi } from 'vitest';

import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { FileDownloadJobHandler } from '@colanode/client/jobs/file-download';
import { LocalFileDownloadJobHandler } from '@colanode/client/jobs/local-file-download';
import { STANDARD_STORAGE_LIMITS } from '@colanode/client/lib/browser-storage';
import type { AppService } from '@colanode/client/services/app-service';
import { FileService } from '@colanode/client/services/workspaces/file-service';
import {
  accountWorkspacePaths,
  type WorkspaceService,
} from '@colanode/client/services/workspaces/workspace-service';
import { DownloadStatus, type LocalFileNode } from '@colanode/client/types';
import { WebPathService } from '@colanode/web/services/path-service';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite'
) as typeof import('node:sqlite');
const databases: Kysely<WorkspaceDatabaseSchema>[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const db of databases.splice(0)) await db.destroy();
});

const refusal = () =>
  Response.json(
    { code: 'file_download_not_allowed', message: 'Not allowed.' },
    { status: 403 }
  );

type Answers = {
  /** Spaces with a limit, or null for a server that knows of none. */
  limited?: string[] | null;
  canDownload?: boolean;
  file?: (purpose: string | null) => Response;
};

const setup = async (answers: Answers = {}) => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE nodes(id,type,parent_id,root_id,attributes,local_revision,server_revision,created_at,created_by,updated_at,updated_by);
    CREATE TABLE local_files(id PRIMARY KEY,version,path,created_at,opened_at,download_status,download_progress,download_retries,download_completed_at,download_error_code,download_error_message);
    CREATE TABLE downloads(id PRIMARY KEY,file_id,version,type,name,path,size,mime_type,status,progress,retries,created_at,started_at,completed_at,error_code,error_message);`);
  const database = new Kysely<WorkspaceDatabaseSchema>({
    dialect: new SqliteDialect({
      database: {
        prepare(sql: string) {
          const statement = sqlite.prepare(sql);
          const values = (parameters: readonly unknown[]) =>
            parameters as SQLInputValue[];
          return {
            reader: statement.columns().length > 0,
            iterate: (parameters: readonly unknown[]) =>
              statement.iterate(...values(parameters)),
            all: (parameters: readonly unknown[]) =>
              statement.all(...values(parameters)),
            run: (parameters: readonly unknown[]) =>
              statement.run(...values(parameters)),
          };
        },
        close: () => sqlite.close(),
      },
    }),
  });
  databases.push(database);
  const now = new Date().toISOString();
  sqlite.prepare('INSERT INTO nodes VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
    'photo',
    'file',
    'page',
    'space',
    JSON.stringify({
      type: 'file',
      name: 'photo.psd',
      subtype: 'image',
      extension: '.psd',
      mimeType: 'image/vnd.adobe.photoshop',
      status: 1,
      version: 'v1',
      size: 4,
    }),
    '1',
    '1',
    now,
    'author',
    null,
    null
  );
  const bytes = new Map<string, string>();
  const fs = {
    makeDirectory: vi.fn(async () => {}),
    exists: vi.fn(async (path: string) => bytes.has(path)),
    copy: vi.fn(async (from: string, to: string) => {
      bytes.set(to, bytes.get(from)!);
    }),
    url: vi.fn(async (path: string) => (bytes.has(path) ? path : null)),
    writeStream: vi.fn(
      async (path: string) =>
        new WritableStream<Uint8Array>({
          write: (chunk) => {
            bytes.set(path, new TextDecoder().decode(chunk));
          },
        })
    ),
  };
  const requests: string[] = [];
  const client = ky.create({
    prefixUrl: 'http://localhost',
    retry: 0,
    fetch: async (request) => {
      const url = new URL((request as Request).url);
      const path = url.pathname.split('/files/')[1]!;
      requests.push(path + url.search);
      const { limited = [], canDownload = true, file } = answers;
      if (path === 'download-limits')
        return limited
          ? Response.json({
              spaces: limited.map((spaceId) => ({
                spaceId,
                downloads: 'editors',
              })),
            })
          : new Response('{}', { status: 400 });
      if (path.endsWith('/download-permission'))
        return Response.json({ canDownload });
      return (
        file?.(url.searchParams.get('purpose')) ?? new Response('from server')
      );
    },
  });
  const server = { isAvailable: true };
  const addJob = vi.fn(async () => {});
  const app = { fs, path: new WebPathService(), jobs: { addJob } };
  const workspace = {
    userId: 'viewer',
    workspaceId: 'workspace',
    paths: accountWorkspacePaths(app.path, 'viewer'),
    accountId: 'account',
    database,
    account: { app, client, server },
  };
  const appService = {
    ...app,
    getWorkspace: () => workspace,
    getAccount: () => workspace.account,
    storage: { getLimits: async () => STANDARD_STORAGE_LIMITS },
    meta: { type: 'web' },
  } as unknown as AppService;
  const service = new FileService(workspace as unknown as WorkspaceService);
  Object.assign(workspace, { files: service });
  const hold = async (status = DownloadStatus.Completed) => {
    const path = 'workspaces/viewer/files/photo.psd';
    if (status === DownloadStatus.Completed) bytes.set(path, 'held');
    sqlite
      .prepare('INSERT INTO local_files VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run('photo', 'v1', path, now, now, status, 0, 0, null, null, null);
  };
  return {
    sqlite,
    database,
    service,
    appService,
    bytes,
    requests,
    server,
    addJob,
    hold,
    answers,
    source: {
      id: 'photo',
      rootId: 'space',
      extension: '.psd',
      status: 1,
      size: 4,
    } as LocalFileNode,
  };
};

it('asks about single files only in spaces that have a limit', async () => {
  const s = await setup({ limited: ['another space'], canDownload: false });
  expect(await s.service.canDownload('photo')).toBe(true);
  expect(await s.service.canDownload('photo')).toBe(true);
  expect(s.requests).toEqual(['download-limits']);

  const limited = await setup({ limited: ['space'], canDownload: false });
  expect(await limited.service.canDownload('photo')).toBe(false);
  expect(limited.requests).toEqual([
    'download-limits',
    'photo/download-permission',
  ]);
  // Out of reach, the last answer counts.
  limited.server.isAvailable = false;
  expect(await limited.service.canDownload('photo')).toBe(false);
});

it('notices a new limit when it is asked again', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const s = await setup({ canDownload: false });
  expect(await s.service.canDownload('photo')).toBe(true);
  s.answers.limited = ['space'];
  vi.setSystemTime(Date.now() + 10_000);
  expect(await s.service.canDownload('photo')).toBe(true);
  expect(await s.service.canDownload('photo', true)).toBe(false);
});

it('does not know with an older server, or without one', async () => {
  const s = await setup({ limited: null });
  expect(await s.service.canDownload('photo')).toBeNull();
  s.server.isAvailable = false;
  expect(await s.service.canDownload('photo')).toBeNull();
});

it('copies the bytes on this device as before when there is no limit', async () => {
  for (const toOtherSpace of [true, false]) {
    const s = await setup();
    await s.hold();
    expect(await s.service.copyContent(s.source, 'copy', toOtherSpace)).toBe(4);
    expect(s.bytes.get('workspaces/viewer/files/copy.psd')).toBe('held');
  }
});

it('does not copy into another space without the permission, not even held bytes', async () => {
  const s = await setup({ limited: ['space'], canDownload: false });
  await s.hold();
  expect(await s.service.copyContent(s.source, 'copy', true)).toBeNull();
  expect([...s.bytes.values()]).toEqual(['held']);
  expect(s.requests.some((path) => path.includes('purpose='))).toBe(false);
});

it('leaves it to the server which files are copied within a limited space', async () => {
  const s = await setup({ limited: ['space'], canDownload: false });
  await s.hold();
  expect(await s.service.copyContent(s.source, 'copy', false)).toBe(11);
  expect(s.bytes.get('workspaces/viewer/files/copy.psd')).toBe('from server');
  expect(s.requests.at(-1)).toBe('photo?purpose=copy-in-space');
  s.answers.file = refusal;
  expect(await s.service.copyContent(s.source, 'second', false)).toBeNull();
});

const queueDownload = (s: Awaited<ReturnType<typeof setup>>) => {
  s.sqlite.exec(
    "INSERT INTO downloads(id,file_id,name,path,size,mime_type,status,progress,retries,created_at) VALUES('download','photo','photo.psd','chosen/photo.psd',4,'x',0,0,0,'2026-01-01')"
  );
  const job = new FileDownloadJobHandler(s.appService);
  return async () => {
    const output = await job.handleJob({
      type: 'file.download',
      userId: 'viewer',
      downloadId: 'download',
    });
    const row = await s.database
      .selectFrom('downloads')
      .selectAll()
      .executeTakeFirstOrThrow();
    return { output, row };
  };
};

it('stops a download at once when it is refused, and says why', async () => {
  const s = await setup({ file: refusal });
  const { output, row } = await queueDownload(s)();
  expect(s.requests).toEqual(['photo?purpose=save']);
  expect(output).toEqual({ type: 'cancel' });
  expect(row).toMatchObject({
    status: DownloadStatus.Failed,
    retries: 0,
    error_code: 'file_download_not_allowed',
    error_message: 'You may not download files in this space.',
  });
  expect(s.bytes.size).toBe(0);
});

it.each([403, 404, 500])(
  'still tries again after another failure (%i)',
  async (status) => {
    const s = await setup({
      file: () => Response.json({ code: 'other', message: 'x' }, { status }),
    });
    const { output, row } = await queueDownload(s)();
    expect(output).toMatchObject({ type: 'retry' });
    expect(row).toMatchObject({ status: DownloadStatus.Pending, retries: 1 });
  }
);

it('asks again when a file that could not be shown is opened later', async () => {
  const s = await setup({ file: refusal });
  await s.hold(DownloadStatus.Pending);
  const job = new LocalFileDownloadJobHandler(s.appService);
  const run = () =>
    job.handleJob({
      type: 'local.file.download',
      userId: 'viewer',
      fileId: 'photo',
    });
  expect(await run()).toEqual({ type: 'cancel' });
  expect(s.requests).toEqual(['photo?purpose=view']);
  expect(await s.service.getLocalFile('photo', false)).toMatchObject({
    downloadStatus: DownloadStatus.Failed,
    downloadErrorCode: 'file_download_not_allowed',
  });
  expect(s.addJob).not.toHaveBeenCalled();

  expect(await s.service.getLocalFile('photo', true)).toMatchObject({
    downloadStatus: DownloadStatus.Pending,
    downloadErrorCode: null,
  });
  expect(s.addJob).toHaveBeenCalledOnce();
  s.answers.file = undefined;
  expect(await run()).toEqual({ type: 'success' });
});
