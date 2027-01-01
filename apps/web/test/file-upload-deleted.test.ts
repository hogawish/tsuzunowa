import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { FileUploadJobHandler } from '@colanode/client/jobs/file-upload';
import type { AppService } from '@colanode/client/services/app-service';
import { UploadStatus } from '@colanode/client/types';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite'
) as typeof import('node:sqlite');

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
  const now = new Date().toISOString();
  // The deletion arrived before the upload began, so there is no node.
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

  // Takes a file as the server does, or refuses it.
  const received = { bytes: '', refusal: 0 };
  const http = createServer((request, response) => {
    let body = '';
    request.on('data', (part: Buffer) => (body += part.toString()));
    request.on('end', () => {
      response.setHeader('Tus-Resumable', '1.0.0');
      if (received.refusal) {
        response.writeHead(received.refusal).end();
      } else if (request.method === 'POST') {
        response.writeHead(201, { Location: request.url! }).end();
      } else {
        received.bytes += body;
        response
          .writeHead(204, { 'Upload-Offset': received.bytes.length })
          .end();
      }
    });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));

  const forgetSentFile = vi.fn();
  const handler = new FileUploadJobHandler({
    meta: { type: 'web', platform: 'test' },
    fs: { readStream: async () => Buffer.from('photo') },
    getWorkspace: () => ({
      userId: 'author',
      workspaceId: 'workspace',
      accountId: 'account',
      database,
      files: { forgetSentFile },
    }),
    getAccount: () => ({
      token: 'token',
      server: {
        isAvailable: true,
        keepsDeleted: true,
        httpBaseUrl: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
      },
    }),
  } as unknown as AppService);
  return {
    received,
    forgetSentFile,
    run: () =>
      handler.handleJob({
        type: 'file.upload',
        userId: 'author',
        fileId: 'photo',
      }),
    uploads: () => database.selectFrom('uploads').selectAll().execute(),
    close: async () => {
      http.closeAllConnections();
      http.close();
      await database.destroy();
    },
  };
};

it('sends a file that was deleted before its upload began', async () => {
  const { received, forgetSentFile, run, uploads, close } = await setup();
  try {
    expect(await run()).toEqual({ type: 'success' });
    expect(received.bytes).toBe('photo');
    expect(await uploads()).toEqual([]);
    expect(forgetSentFile).toHaveBeenCalledWith('photo');
  } finally {
    await close();
  }
});

it('keeps it for as long as the server may still take it', async () => {
  const { received, forgetSentFile, run, uploads, close } = await setup();
  try {
    // Not one that is tried again within the same upload.
    received.refusal = 410;
    for (let round = 0; round < 3; round++)
      expect(await run()).toMatchObject({ type: 'retry' });
    expect(await uploads()).toEqual([
      expect.objectContaining({ status: UploadStatus.Pending, retries: 9 }),
    ]);
    expect(forgetSentFile).not.toHaveBeenCalled();

    received.refusal = 0;
    expect(await run()).toEqual({ type: 'success' });
    expect(received.bytes).toBe('photo');
  } finally {
    await close();
  }
});
