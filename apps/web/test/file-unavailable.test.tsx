import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { render, screen } from '@testing-library/react';
import { HTTPError } from 'ky';
import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { FileDownloadJobHandler } from '@colanode/client/jobs/file-download';
import { LocalFileDownloadJobHandler } from '@colanode/client/jobs/local-file-download';
import type { AppService } from '@colanode/client/services/app-service';
import { DownloadStatus, type LocalFileNode } from '@colanode/client/types';
import { ApiErrorCode, FileStatus } from '@colanode/core';
import { FilePreview } from '@colanode/ui/components/files/file-preview';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite'
) as typeof import('node:sqlite');

const shown = vi.hoisted(() => ({ localFile: {} as object }));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'viewer' }),
}));
vi.mock('@colanode/ui/hooks/use-live-query', () => ({
  useLiveQuery: () => ({ isPending: false, data: shown.localFile }),
}));

const open: Kysely<WorkspaceDatabaseSchema>[] = [];
afterEach(async () => {
  for (const database of open.splice(0)) await database.destroy();
});

const now = '2026-01-02T03:04:05.000Z';

const setup = async () => {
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
  open.push(database);
  await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  await database
    .insertInto('nodes')
    .values({
      id: 'photo',
      root_id: 'space',
      attributes: JSON.stringify({
        type: 'file',
        name: 'photo.png',
        parentId: 'space',
        status: FileStatus.Ready,
      }),
      created_at: now,
      created_by: 'author',
      local_revision: '0',
      server_revision: '1',
    })
    .execute();
  await database
    .insertInto('local_files')
    .values({
      id: 'photo',
      version: 'v1',
      path: 'photo.png',
      created_at: now,
      opened_at: now,
      download_status: DownloadStatus.Pending,
      download_progress: 0,
      download_retries: 9,
      download_completed_at: null,
      download_error_code: null,
      download_error_message: null,
    })
    .execute();
  await database
    .insertInto('downloads')
    .values({
      // The table needs a type that its code no longer has.
      ...{ type: 0 },
      id: 'saved',
      file_id: 'photo',
      version: 'v1',
      name: 'photo.png',
      path: 'saved.png',
      size: 3,
      mime_type: 'image/png',
      status: DownloadStatus.Pending,
      progress: 0,
      retries: 9,
      created_at: now,
    })
    .execute();

  const get = vi.fn();
  const app = {
    getWorkspace: () => ({
      userId: 'viewer',
      workspaceId: 'workspace',
      accountId: 'account',
      database,
      account: { client: { get } },
      files: { getFileUrl: async () => null },
    }),
    getAccount: () => ({ server: { isAvailable: true } }),
    meta: { type: 'web' },
    storage: { getLimits: async () => ({ files: { keep: true } }) },
    fs: {
      writeStream: async () => new WritableStream(),
      url: async () => null,
    },
  } as unknown as AppService;
  const run = async () => [
    await new LocalFileDownloadJobHandler(app).handleJob({
      type: 'local.file.download',
      userId: 'viewer',
      fileId: 'photo',
    }),
    await new FileDownloadJobHandler(app).handleJob({
      type: 'file.download',
      userId: 'viewer',
      downloadId: 'saved',
    }),
  ];
  const read = async () => ({
    local: await database
      .selectFrom('local_files')
      .selectAll()
      .executeTakeFirstOrThrow(),
    saved: await database
      .selectFrom('downloads')
      .selectAll()
      .executeTakeFirstOrThrow(),
  });
  return { get, run, read };
};

const httpError = (status: number) =>
  new HTTPError(
    new Response(null, { status }),
    new Request('http://localhost/'),
    {} as never
  );

it('keeps waiting for a file the server cannot read right now', async () => {
  const { get, run, read } = await setup();
  get.mockRejectedValue(httpError(503));
  // One more failure of another kind would give up here.
  for (let attempt = 0; attempt < 3; attempt++)
    for (const output of await run()) expect(output.type).toBe('retry');
  const { local, saved } = await read();
  expect(local).toMatchObject({
    download_status: DownloadStatus.Pending,
    download_retries: 9,
    download_error_code: ApiErrorCode.FileUnavailable,
  });
  expect(saved).toMatchObject({
    status: DownloadStatus.Pending,
    retries: 9,
    error_code: ApiErrorCode.FileUnavailable,
  });

  get.mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])));
  for (const output of await run()) expect(output.type).toBe('success');
  const after = await read();
  expect(after.local).toMatchObject({
    download_status: DownloadStatus.Completed,
    download_error_code: null,
  });
  expect(after.saved).toMatchObject({
    status: DownloadStatus.Completed,
    error_code: null,
  });
});

it('still gives up on a file that is gone', async () => {
  const { get, run, read } = await setup();
  get.mockRejectedValue(httpError(404));
  for (const output of await run()) expect(output.type).toBe('cancel');
  const { local, saved } = await read();
  expect(local.download_status).toBe(DownloadStatus.Failed);
  expect(saved.status).toBe(DownloadStatus.Failed);
});

it('says that a file cannot be opened right now', () => {
  const file = {
    id: 'photo',
    subtype: 'image',
    mimeType: 'image/png',
    status: FileStatus.Ready,
  } as LocalFileNode;
  const localFile = {
    downloadStatus: DownloadStatus.Pending,
    downloadProgress: 0,
    downloadErrorCode: ApiErrorCode.FileUnavailable as string | null,
  };
  shown.localFile = localFile;
  const { rerender } = render(<FilePreview file={file} />);
  expect(screen.getByText(/cannot be opened right now/)).toBeTruthy();

  shown.localFile = { ...localFile, downloadErrorCode: null };
  rerender(<FilePreview file={{ ...file }} />);
  expect(screen.queryByText(/cannot be opened right now/)).toBeNull();
});
