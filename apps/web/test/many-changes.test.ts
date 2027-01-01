import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { HTTPError } from 'ky';
import { Kysely, SqliteDialect } from 'kysely';
import { afterEach, expect, it, vi } from 'vitest';

import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { MutationsSyncJobHandler } from '@colanode/client/jobs/mutations-sync';
import type { AppService } from '@colanode/client/services/app-service';
import { MutationService } from '@colanode/client/services/workspaces/mutation-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { MutationStatus } from '@colanode/core';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const setup = (count: number, data = '') => {
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite'
  ) as typeof import('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(
    `CREATE TABLE mutations(id PRIMARY KEY,type,data,created_at,retries);
     CREATE TABLE undone_changes(id PRIMARY KEY,data,created_at)`
  );
  const database = new Kysely<WorkspaceDatabaseSchema>({
    dialect: new SqliteDialect({
      database: {
        prepare(sql) {
          const statement = sqlite.prepare(sql);
          return {
            reader: statement.columns().length > 0,
            run: (values) => statement.run(...(values as SQLInputValue[])),
            all: (values) => statement.all(...(values as SQLInputValue[])),
            iterate: (values) =>
              statement.iterate(...(values as SQLInputValue[])),
          };
        },
        close: () => sqlite.close(),
      },
    }),
  });
  closers.push(() => database.destroy());
  const insert = sqlite.prepare('INSERT INTO mutations VALUES(?,?,?,?,0)');
  const ids = Array.from({ length: count }, (_, index) =>
    String(index).padStart(5, '0')
  );
  for (const id of ids)
    insert.run(
      id,
      'node.update',
      JSON.stringify({ nodeId: id, updateId: id, data }),
      '2026-01-01'
    );

  const sent: string[][] = [];
  const post = vi.fn((_url, { json }) => ({
    json: async () => {
      const batch = json.mutations.map(({ id }: { id: string }) => id);
      sent.push(batch);
      return {
        results: batch.map((id: string) => ({ id, status: MutationStatus.OK })),
      };
    },
  }));
  const account = {
    token: 'token',
    server: { isAvailable: true },
    client: { post },
  };
  const workspace = {
    database,
    userId: 'editor',
    accountId: 'account',
    workspaceId: 'workspace',
    nodes: { settleNodeEdits: async () => true },
    account,
  } as unknown as WorkspaceService;
  Object.assign(workspace, { mutations: new MutationService(workspace) });
  const job = new MutationsSyncJobHandler({
    getWorkspace: () => workspace,
    getAccount: () => account,
  } as unknown as AppService);
  return {
    ids,
    sent,
    post,
    run: () => job.handleJob({ type: 'mutations.sync', userId: 'editor' }),
  };
};

it('sends thousands of changes in order and in few requests', async () => {
  const { ids, sent, run } = setup(5_000);
  expect(await run()).toEqual({ type: 'success' });
  expect(sent.flat()).toEqual(ids);
  // The server takes a hundred a minute, for everything the device asks.
  expect(sent.length).toBeLessThanOrEqual(30);
});

it('sends fewer at once when they are large', async () => {
  const { ids, sent, run } = setup(5, 'a'.repeat(3 * 1024 * 1024));
  expect(await run()).toEqual({ type: 'success' });
  expect(sent.map((batch) => batch.length)).toEqual([2, 2, 1]);
  expect(sent.flat()).toEqual(ids);
});

it('goes on when the server said it would answer again', async () => {
  const { ids, sent, post, run } = setup(3);
  const refuse = (headers?: Record<string, string>, status = 429) =>
    post.mockImplementationOnce(() => ({
      json: async () => {
        throw new HTTPError(
          new Response(null, { status, headers }),
          new Request('http://localhost'),
          {} as never
        );
      },
    }));
  refuse({ 'Retry-After': '12' });
  expect(await run()).toEqual({ type: 'retry', delay: 12_000 });
  refuse({ 'Retry-After': '3600' });
  expect(await run()).toEqual({ type: 'retry', delay: 60_000 });
  refuse();
  expect(await run()).toEqual({ type: 'retry', delay: 5_000 });
  refuse({}, 503);
  expect(await run()).toEqual({ type: 'retry', delay: 5_000 });
  expect(await run()).toEqual({ type: 'success' });
  expect(sent.flat()).toEqual(ids);
});
