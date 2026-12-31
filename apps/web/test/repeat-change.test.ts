import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, expect, it, vi } from 'vitest';

import {
  appDatabaseMigrations,
  type AppDatabaseSchema,
} from '@colanode/client/databases/app';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { MessageCreateMutationHandler } from '@colanode/client/handlers/mutations/messages/message-create';
import {
  forgetFinishedChanges,
  noteFinishedChange,
  readFinishedChange,
} from '@colanode/client/lib/finished-changes';
import { getRepeat, nameCreated } from '@colanode/client/lib/repeat-change';
import type { AppService } from '@colanode/client/services/app-service';
import { FileService } from '@colanode/client/services/workspaces/file-service';
import {
  accountWorkspacePaths,
  type WorkspaceService,
} from '@colanode/client/services/workspaces/workspace-service';
import { WebPathService } from '@colanode/web/services/path-service';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite'
) as typeof import('node:sqlite');
const open: Kysely<never>[] = [];
afterEach(async () => {
  for (const database of open.splice(0)) await database.destroy();
});

const createDatabase = <T>(schema = '') => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schema);
  const database = new Kysely<T>({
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
  open.push(database as unknown as Kysely<never>);
  return database;
};

const createAppDatabase = async () => {
  const database = createDatabase<AppDatabaseSchema>();
  const { error } = await new Migrator({
    db: database,
    provider: { getMigrations: async () => appDatabaseMigrations },
  }).migrateToLatest();
  expect(error).toBeUndefined();
  return database;
};

const now = new Date().toISOString();

const setup = async () => {
  const appDatabase = await createAppDatabase();
  await appDatabase
    .insertInto('temp_files')
    .values({
      id: 'temp',
      name: 'a.txt',
      path: 'temp/a.txt',
      size: 4,
      subtype: 'other',
      mime_type: 'text/plain',
      extension: '.txt',
      created_at: now,
      opened_at: now,
    })
    .execute();
  const database = createDatabase<WorkspaceDatabaseSchema>(`
    CREATE TABLE nodes(id PRIMARY KEY,type,parent_id,root_id,attributes,local_revision,server_revision,created_at,created_by,updated_at,updated_by);
    CREATE TABLE uploads(file_id PRIMARY KEY,status,retries,created_at,completed_at,progress,error_code,error_message);
    CREATE TABLE local_files(id PRIMARY KEY,version,path,created_at,opened_at,download_status,download_progress,download_retries,download_completed_at,download_error_code,download_error_message);`);
  const createNode = vi.fn(
    ({ id, attributes, parentId }: Record<string, unknown>) =>
      database
        .insertInto('nodes')
        .returningAll()
        .values({
          id,
          type: (attributes as { type: string }).type,
          parent_id: parentId,
          root_id: 'root',
          attributes: JSON.stringify(attributes),
          local_revision: '0',
          server_revision: '0',
          created_at: now,
          created_by: 'me',
        } as never)
        .executeTakeFirstOrThrow()
  );
  await createNode({ id: 'page', attributes: { type: 'page' } });
  createNode.mockClear();
  const stored = new Set(['temp/a.txt']);
  const fs = {
    makeDirectory: async () => {},
    copy: vi.fn(async (from: string, to: string) => {
      if (!stored.has(from)) throw new Error('missing');
      stored.add(to);
    }),
    delete: vi.fn(async (path: string) => void stored.delete(path)),
    url: async () => null,
  };
  const addJob = vi.fn(async () => {});
  const app = {
    fs,
    path: new WebPathService(),
    jobs: { addJob },
    database: appDatabase,
  };
  const workspace = {
    userId: 'me',
    workspaceId: 'space',
    accountId: 'account',
    database,
    paths: accountWorkspacePaths(app.path, 'me'),
    account: { app },
    nodes: { createNode },
  } as unknown as WorkspaceService;
  const files = new FileService(workspace);
  Object.assign(workspace, { files });
  return { files, workspace, database, createNode, fs, addJob, app };
};

it.each(['copy', 'delete', 'createNode'] as const)(
  'goes on with a file that was cut off at %s, and makes one',
  async (step) => {
    const test = await setup();
    const cut = step === 'createNode' ? test.createNode : test.fs[step];
    cut.mockImplementationOnce((() =>
      Promise.reject(new Error('stopped'))) as never);
    const create = () => test.files.createFile('file', 'temp', 'page');
    await expect(create()).rejects.toThrow('stopped');
    await create();
    await create();

    const count = async (table: 'nodes' | 'uploads' | 'local_files') =>
      (await test.database.selectFrom(table).selectAll().execute()).length;
    expect(await count('nodes')).toBe(2);
    expect(await count('uploads')).toBe(1);
    expect(await count('local_files')).toBe(1);
    expect(test.addJob).toHaveBeenCalledWith(
      { type: 'file.upload', userId: 'me', fileId: 'file' },
      expect.anything()
    );
  }
);

it('sends a message once, with the attachment that was missing', async () => {
  const { workspace, app, createNode, files } = await setup();
  const handler = new MessageCreateMutationHandler({
    ...app,
    getWorkspace: () => workspace,
  } as unknown as AppService);
  const input = nameCreated({
    type: 'message.create',
    userId: 'me',
    parentId: 'page',
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] },
        { type: 'tempFile', attrs: { id: 'temp' } },
      ],
    },
  });
  vi.spyOn(files, 'createFile').mockRejectedValueOnce(new Error('stopped'));
  await expect(handler.handleMutation(input)).rejects.toThrow('stopped');
  const result = await handler.handleMutation(input);
  expect(result).toEqual({ id: input.messageId });
  expect(createNode.mock.calls.map(([node]) => node.id)).toEqual([
    input.messageId,
    input.fileIds!.temp,
  ]);
});

it('remembers what was done, for a while', async () => {
  const app = { database: await createAppDatabase() } as AppService;
  const result = { success: true, output: { id: 'made' } } as never;
  await noteFinishedChange(app, 'one', result);
  await noteFinishedChange(app, 'one', result);
  expect(await readFinishedChange(app, 'one')).toEqual(result);
  expect(await readFinishedChange(app, 'two')).toBeNull();
  await forgetFinishedChanges(app);
  expect(await readFinishedChange(app, 'one')).toEqual(result);
  const later = Date.now() + 31 * 24 * 60 * 60 * 1000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
  await forgetFinishedChanges(app);
  clock.mockRestore();
  expect(await readFinishedChange(app, 'one')).toBeNull();
});

it('repeats what only reads, and never what the server may have done', () => {
  const share = { type: 'page.share', userId: 'me', pageId: 'page' };
  expect(getRepeat({ ...share, action: 'read' } as never)).toBe('freely');
  expect(getRepeat({ ...share, action: 'edit' } as never)).toBe('never');
  expect(getRepeat({ type: 'users.create' } as never)).toBe('never');
});
