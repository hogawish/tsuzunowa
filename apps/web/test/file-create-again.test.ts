import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, SqliteDialect } from 'kysely';
import { afterEach, expect, it, vi } from 'vitest';

import type { AppDatabaseSchema } from '@colanode/client/databases/app';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { FileService } from '@colanode/client/services/workspaces/file-service';
import {
  accountWorkspacePaths,
  type WorkspaceService,
} from '@colanode/client/services/workspaces/workspace-service';
import { UploadStatus } from '@colanode/client/types';
import { FileStatus } from '@colanode/core';
import { WebPathService } from '@colanode/web/services/path-service';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite'
) as typeof import('node:sqlite');
const databases: { destroy: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) await db.destroy();
});

const open = <T>(schema: string) => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schema);
  const values = (parameters: readonly unknown[]) =>
    parameters as SQLInputValue[];
  const database = new Kysely<T>({
    dialect: new SqliteDialect({
      database: {
        prepare(sql: string) {
          const statement = sqlite.prepare(sql);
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
  return { sqlite, database };
};

const setup = () => {
  const { sqlite, database } = open<WorkspaceDatabaseSchema>(`
    CREATE TABLE nodes(id PRIMARY KEY,type,parent_id,root_id,attributes,local_revision,server_revision,created_at,created_by,updated_at,updated_by);
    CREATE TABLE local_files(id PRIMARY KEY,version,path,created_at,opened_at,download_status,download_progress,download_retries,download_completed_at,download_error_code,download_error_message);
    CREATE TABLE uploads(file_id PRIMARY KEY,status,progress,retries,created_at,started_at,completed_at,error_code,error_message);`);
  const app = open<AppDatabaseSchema>(
    'CREATE TABLE temp_files(id PRIMARY KEY,name,size,mime_type,subtype,path,extension,created_at,opened_at);'
  );
  const addNode = (id: string, type: string, attributes: object) =>
    sqlite
      .prepare('INSERT INTO nodes VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        id,
        type,
        type === 'file' ? 'page' : null,
        'page',
        JSON.stringify({ type, ...attributes }),
        '1',
        '0',
        '2027-01-01T00:00:00.000Z',
        'me',
        null,
        null
      );
  addNode('page', 'page', { name: 'Page', parentId: 'space' });
  const bytes = new Map<string, string>();
  const createNode = vi.fn(async ({ id, attributes }) => {
    addNode(id, 'file', attributes);
    return { created_at: '2027-01-01T00:00:00.000Z' };
  });
  const addJob = vi.fn();
  const service = new FileService({
    userId: 'me',
    workspaceId: 'workspace',
    accountId: 'account',
    paths: accountWorkspacePaths(new WebPathService(), 'me'),
    database,
    nodes: { createNode },
    account: {
      app: {
        database: app.database,
        path: new WebPathService(),
        jobs: { addJob },
        storage: { getLimits: async () => ({}) },
        fs: {
          makeDirectory: async () => {},
          copy: async (from: string, to: string) =>
            void bytes.set(to, bytes.get(from)!),
          delete: async (path: string) => void bytes.delete(path),
          url: async (path: string) => path,
        },
      },
      server: { server: { attributes: {} } },
    },
  } as unknown as WorkspaceService);
  const add = async (content = 'content') => {
    bytes.set('temp/photo', content);
    app.sqlite
      .prepare('INSERT INTO temp_files VALUES(?,?,?,?,?,?,?,?,?)')
      .run(
        'temp',
        'photo.png',
        7,
        'image/png',
        'image',
        'temp/photo',
        '.png',
        '',
        ''
      );
    await service.createFile('photo', 'temp', 'page');
    expect(app.sqlite.prepare('SELECT * FROM temp_files').all()).toEqual([]);
    expect(bytes.has('temp/photo')).toBe(false);
  };
  const uploads = () => sqlite.prepare('SELECT * FROM uploads').all();
  return { sqlite, bytes, createNode, addJob, add, uploads, addNode };
};

it('does not add an attachment a second time while it is on its way', async () => {
  const { add, createNode, addJob, uploads } = setup();
  await add();
  await add();
  expect(createNode).toHaveBeenCalledTimes(1);
  expect(addJob).toHaveBeenCalledTimes(1);
  expect(uploads()).toHaveLength(1);
});

it.each([
  ['was cut off before its content was kept', 'DELETE FROM uploads'],
  [
    'was given up',
    `UPDATE uploads SET status = ${UploadStatus.Failed}, retries = 10`,
  ],
])('sends an attachment again that %s', async (_, sql) => {
  const { add, sqlite, createNode, addJob, uploads } = setup();
  await add();
  sqlite.exec(sql);
  await add();
  expect(createNode).toHaveBeenCalledTimes(1);
  expect(addJob).toHaveBeenCalledTimes(2);
  expect(uploads()).toMatchObject([
    { file_id: 'photo', status: UploadStatus.Pending, retries: 0 },
  ]);
});

it('leaves an attachment alone that the server has', async () => {
  const { add, addNode, addJob, uploads } = setup();
  addNode('photo', 'file', {
    parentId: 'page',
    name: 'photo.png',
    status: FileStatus.Ready,
  });
  await add();
  expect(addJob).not.toHaveBeenCalled();
  expect(uploads()).toEqual([]);
});
