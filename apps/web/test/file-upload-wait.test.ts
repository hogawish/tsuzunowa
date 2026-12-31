import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { DetailedError, type UploadOptions } from 'tus-js-client';
import { expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { FileUploadJobHandler } from '@colanode/client/jobs/file-upload';
import type { AppService } from '@colanode/client/services/app-service';
import { UploadStatus } from '@colanode/client/types';
import { FileStatus } from '@colanode/core';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite'
) as typeof import('node:sqlite');

const answer = vi.hoisted(() => ({
  error: null as Error | null,
  before: null as (() => Promise<unknown>) | null,
}));
vi.mock('tus-js-client', async (original) => ({
  ...(await original<typeof import('tus-js-client')>()),
  Upload: class {
    constructor(
      _: unknown,
      private readonly options: UploadOptions
    ) {}
    findPreviousUploads = async () => [];
    async start() {
      await answer.before?.();
      if (answer.error) this.options.onError?.(answer.error as DetailedError);
      else this.options.onSuccess?.({} as never);
    }
  },
}));

const now = '2026-01-02T03:04:05.000Z';
const refusal = (code: string, retryAfter?: string, status = 429) =>
  new DetailedError(
    'refused',
    undefined,
    {
      getHeader: () => undefined,
      getMethod: () => 'POST',
      getURL: () => '',
    } as never,
    {
      getStatus: () => status,
      getHeader: () => retryAfter,
      getBody: () => JSON.stringify({ code, message: 'Wait.' }),
      getUnderlyingObject: () => null,
    }
  );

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
  await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  const addNode = () =>
    database
      .insertInto('nodes')
      .values({
        id: 'photo',
        root_id: 'space',
        attributes: JSON.stringify({
          type: 'file',
          name: 'photo.png',
          parentId: 'space',
          status: FileStatus.Pending,
        }),
        created_at: now,
        created_by: 'author',
        local_revision: '0',
        server_revision: '1',
      })
      .execute();
  await addNode();
  await database
    .insertInto('local_files')
    .values({
      id: 'photo',
      version: 'v1',
      path: 'photo.png',
      created_at: now,
      opened_at: now,
      download_status: 0,
      download_progress: 0,
      download_retries: 0,
    })
    .execute();
  await database
    .insertInto('uploads')
    .values({
      file_id: 'photo',
      status: UploadStatus.Pending,
      progress: 0,
      retries: 9,
      created_at: now,
    })
    .execute();
  const forgetSentFile = vi.fn();
  const workspace = {
    userId: 'author',
    workspaceId: 'workspace',
    accountId: 'account',
    database,
    files: { forgetSentFile },
  };
  const server = {
    isAvailable: true,
    httpBaseUrl: 'https://example.com',
    keepsDeleted: false,
    sync: vi.fn(async () => false),
  };
  const handler = new FileUploadJobHandler({
    meta: { type: 'web', platform: 'test' },
    fs: { readStream: async () => new Blob(['photo']) },
    getWorkspace: () => workspace,
    getAccount: () => ({ token: 'token', server }),
  } as unknown as AppService);
  const run = () =>
    handler.handleJob({
      type: 'file.upload',
      userId: 'author',
      fileId: 'photo',
    });
  const read = () =>
    database.selectFrom('uploads').selectAll().executeTakeFirstOrThrow();
  return { database, server, addNode, forgetSentFile, run, read };
};

it('waits for room on the server without using up its tries', async () => {
  const { database, server, run, read } = await setup();
  const { sync } = server;
  answer.error = refusal('server_storage_low', '90');
  expect(await run()).toEqual({ type: 'retry', delay: 90_000 });
  answer.error = refusal('server_storage_low');
  expect(await run()).toEqual({ type: 'retry', delay: 60_000 });
  expect(await read()).toMatchObject({
    status: UploadStatus.Pending,
    retries: 9,
    error_code: null,
  });

  // An address the server does not accept says nothing about the file.
  expect(sync).not.toHaveBeenCalled();
  answer.error = refusal('ip_not_allowed', undefined, 403);
  expect(await run()).toEqual({ type: 'retry', delay: 5000 });
  expect(await read()).toMatchObject({
    status: UploadStatus.Pending,
    retries: 9,
    error_code: null,
  });
  expect(sync).toHaveBeenCalledOnce();

  answer.error = null;
  expect(await run()).toEqual({ type: 'success' });
  expect((await read()).status).toBe(UploadStatus.Completed);

  // Any other refusal still counts.
  answer.error = refusal('too_many_requests', '90');
  expect(await run()).toEqual({ type: 'cancel' });
  expect((await read()).status).toBe(UploadStatus.Failed);
  await database.destroy();
});

it('sends a file to the end that was deleted meanwhile', async () => {
  const { database, server, forgetSentFile, run, read } = await setup();
  const uploads = () => database.selectFrom('uploads').selectAll().execute();
  server.keepsDeleted = true;
  await database.deleteFrom('nodes').execute();

  // The server does not have the node yet, so it could not take the file.
  await database
    .insertInto('mutations')
    .values({
      id: 'create',
      type: 'node.create',
      data: JSON.stringify({ nodeId: 'photo' }),
      created_at: now,
      retries: 0,
    })
    .execute();
  answer.error = null;
  expect(await run()).toMatchObject({ type: 'retry' });
  await database.deleteFrom('mutations').execute();

  answer.error = refusal('server_storage_low', '90');
  expect(await run()).toEqual({ type: 'retry', delay: 90_000 });
  expect((await read()).status).toBe(UploadStatus.Pending);
  expect(forgetSentFile).not.toHaveBeenCalled();

  answer.error = null;
  expect(await run()).toEqual({ type: 'success' });
  expect(await uploads()).toEqual([]);
  expect(forgetSentFile).toHaveBeenCalledWith('photo');
  await database.destroy();
});

it('does not give up on one that is restored while it is refused', async () => {
  const { database, server, addNode, forgetSentFile, run, read } =
    await setup();
  server.keepsDeleted = true;
  await database.updateTable('uploads').set({ retries: 0 }).execute();
  await database.deleteFrom('nodes').execute();
  // Once there is room again, it is sent.
  answer.error = refusal('workspace_storage_limit_exceeded', undefined, 413);
  expect(await run()).toMatchObject({ type: 'retry' });

  answer.error = refusal('file_not_found', undefined, 404);
  answer.before = addNode;
  expect(await run()).toMatchObject({ type: 'retry' });
  answer.before = null;
  expect(forgetSentFile).not.toHaveBeenCalled();
  answer.error = null;
  expect(await run()).toEqual({ type: 'success' });
  expect((await read()).status).toBe(UploadStatus.Completed);
  await database.destroy();
});

it('gives up on a deleted file that the server does not take', async () => {
  const { database, server, forgetSentFile, run } = await setup();
  server.keepsDeleted = true;
  await database.updateTable('uploads').set({ retries: 0 }).execute();
  await database.deleteFrom('nodes').execute();
  answer.error = refusal('file_not_found', undefined, 404);
  expect(await run()).toEqual({ type: 'cancel' });
  expect(await database.selectFrom('uploads').selectAll().execute()).toEqual(
    []
  );
  expect(forgetSentFile).toHaveBeenCalledOnce();
  await database.destroy();
});
