import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { DatabaseAheadService } from '@colanode/client/services/workspaces/database-ahead-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import { SyncService } from '@colanode/client/services/workspaces/sync-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  generateId,
  IdType,
  recordAttributesSchema,
  type DatabaseAheadInput,
  type DatabaseAheadNode,
  type SyncNodeUpdateData,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const rootId = generateId(IdType.Space);
const databaseId = generateId(IdType.Database);
const createdAt = '2026-12-01T00:00:00.000Z';

const attributes = (name: string) => ({
  type: 'record' as const,
  parentId: databaseId,
  databaseId,
  name,
  fields: {},
});

/** A row created at one revision and renamed at a later one. */
const buildRow = (created: number, renamed: number) => {
  const id = generateId(IdType.Record);
  const doc = new YDoc();
  const first = doc.update(recordAttributesSchema, attributes('first'))!;
  const second = doc.update(recordAttributesSchema, attributes('second'))!;
  const update = (data: Uint8Array, revision: number): SyncNodeUpdateData => ({
    id: generateId(IdType.Update),
    nodeId: id,
    rootId,
    workspaceId: 'workspace',
    createdBy: 'owner',
    createdAt,
    revision: String(revision),
    hasDocument: false,
    data: encodeState(data),
    mergedUpdates: null,
  });
  const ahead: DatabaseAheadNode = {
    id,
    rootId,
    revision: String(renamed),
    state: encodeState(doc.getState()),
    hasDocument: false,
    createdAt,
    createdBy: 'owner',
    updatedAt: '2026-12-02T00:00:00.000Z',
    updatedBy: 'editor',
  };
  return {
    id,
    doc,
    ahead,
    stream: [update(first, created), update(second, renamed)],
  };
};

const build = async () => {
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite'
  ) as typeof import('node:sqlite');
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
  const migration = await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  expect(migration.error).toBeUndefined();

  const server = { rows: [] as DatabaseAheadNode[], down: false };
  const post = vi.fn(
    (_path: string, options: { json: DatabaseAheadInput }) => ({
      json: async () => {
        if (server.down) throw new Error('offline');
        const include = options.json.rows?.include;
        const nodes = server.rows.filter(
          (row) => !include || include.includes(row.id)
        );
        return { nodes, rowCount: nodes.length, hasMore: false };
      },
    })
  );
  const access = { granted: true };
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'owner',
    accountId: 'account',
    account: { client: { post } },
    collaborations: {
      getCollaboration: () => (access.granted ? {} : undefined),
    },
    nodeCounters: { checkCountersForCreatedNode: async () => {} },
  } as unknown as WorkspaceService;
  const reading = { first: true };
  Object.assign(workspace, {
    nodes: new NodeService(workspace),
    synchronizer: {
      isReadingFirst: () => reading.first,
      get isReadingAnyFirst() {
        return reading.first;
      },
    },
  });
  const service = new DatabaseAheadService(workspace);
  const readRows = async () =>
    (
      await database
        .selectFrom('nodes')
        .select(['id', 'attributes', 'server_revision'])
        .execute()
    ).map((row) => ({
      id: row.id,
      name: JSON.parse(row.attributes).name as string,
      revision: String(row.server_revision),
    }));
  const page = (rows: object = {}) =>
    service.fetch({
      databaseId,
      rootId,
      rows: { filters: [], sorts: [], offset: 0, limit: 25, ...rows },
    });
  return {
    service,
    database,
    workspace,
    server,
    post,
    access,
    reading,
    readRows,
    page,
  };
};

let f: Awaited<ReturnType<typeof build>>;
beforeEach(async () => {
  f = await build();
});
afterEach(() => f.database.destroy());

it('shows rows ahead of the stream, which then neither repeats nor undoes them', async () => {
  const row = buildRow(5, 90);
  f.server.rows = [row.ahead];
  expect(await f.page()).toEqual({
    status: 'ready',
    rowCount: 1,
    hasMore: false,
  });
  const there = [{ id: row.id, name: 'second', revision: '90' }];
  expect(await f.readRows()).toEqual(there);

  // The stream comes past with the row as it was first written.
  for (const update of row.stream) {
    await f.workspace.nodes.syncServerNodeUpdate(update);
    expect(await f.readRows()).toEqual(there);
  }

  // What changes after that is applied as usual.
  const third = row.doc.update(recordAttributesSchema, attributes('third'))!;
  await f.workspace.nodes.syncServerNodeUpdate({
    ...row.stream[1]!,
    id: generateId(IdType.Update),
    revision: '91',
    data: encodeState(third),
  });
  expect(await f.readRows()).toEqual([
    { id: row.id, name: 'third', revision: '91' },
  ]);
});

it('leaves a row that is already here, or was deleted here, as it is', async () => {
  const [held, deleted, fresh] = [
    buildRow(1, 10),
    buildRow(2, 11),
    buildRow(3, 12),
  ];
  await f.workspace.nodes.syncServerNodeUpdate(held.stream[0]!);
  await f.database
    .insertInto('tombstones')
    .values({ id: deleted.id, data: '{}', deleted_at: createdAt })
    .execute();
  f.server.rows = [held.ahead, deleted.ahead, fresh.ahead];
  await f.page();
  expect(new Set((await f.readRows()).map((row) => row.id))).toEqual(
    new Set([held.id, fresh.id])
  );
  expect((await f.readRows()).find((row) => row.id === held.id)).toMatchObject({
    name: 'first',
    revision: '1',
  });
});

it('does not ask for the same rows twice, nor for named rows it holds', async () => {
  const [a, b] = [buildRow(1, 10), buildRow(2, 11)];
  f.server.rows = [a.ahead, b.ahead];
  await Promise.all([f.page({ limit: 1 }), f.page({ limit: 1 })]);
  await f.page({ limit: 1 });
  expect(f.post).toHaveBeenCalledTimes(1);

  const c = buildRow(3, 12);
  f.server.rows.push(c.ahead);
  await f.page({ include: [a.id, c.id] });
  expect(f.post).toHaveBeenCalledTimes(2);
  expect(f.post.mock.lastCall![1].json.rows?.include).toEqual([c.id]);
  await f.page({ include: [b.id, c.id] });
  expect(f.post).toHaveBeenCalledTimes(2);
});

it('says so when there is no answer, and may ask again', async () => {
  const row = buildRow(1, 10);
  f.server.rows = [row.ahead];
  f.server.down = true;
  expect(await f.page()).toMatchObject({ status: 'failed' });
  expect(await f.readRows()).toEqual([]);

  // The stream still brings the row.
  await f.workspace.nodes.syncServerNodeUpdate(row.stream[0]!);
  expect(await f.readRows()).toHaveLength(1);

  f.server.down = false;
  expect(await f.page()).toMatchObject({ status: 'ready' });
});

it('asks for nothing once the space has been read', async () => {
  f.reading.first = false;
  expect(await f.page()).toMatchObject({ status: 'skipped' });
  expect(f.post).not.toHaveBeenCalled();
});

it('writes nothing for a space the reader has lost meanwhile', async () => {
  f.server.rows = [buildRow(1, 10).ahead];
  f.access.granted = false;
  await f.page();
  expect(await f.readRows()).toEqual([]);
});

it('discards an older reply even if access was granted again', async () => {
  f.server.rows = [buildRow(1, 10).ahead];
  const old = f.page();
  f.service.invalidate();
  expect(await old).toMatchObject({ status: 'failed' });
  expect(await f.readRows()).toEqual([]);
  expect(await f.page()).toMatchObject({ status: 'ready' });
  expect(await f.readRows()).toHaveLength(1);
});

it('rejects replies from another root and inactive memberships', async () => {
  const row = buildRow(1, 10).ahead;
  f.server.rows = [{ ...row, rootId: 'different' }];
  expect(await f.page()).toMatchObject({ status: 'failed' });
  f.server.rows = [row];
  Object.assign(f.workspace.collaborations, {
    getCollaboration: () => ({ deleted_at: createdAt }),
  });
  expect(await f.page()).toMatchObject({ status: 'failed' });
  expect(await f.readRows()).toEqual([]);
});

it('remembers across restarts that a space was read, until access ends', async () => {
  const start = () => {
    const service = new SyncService(
      Object.assign(Object.create(f.workspace), {
        users: { syncServerUser: () => {} },
        collaborations: { syncServerCollaboration: () => {} },
        nodeInteractions: { syncServerNodeInteraction: () => {} },
        nodeReactions: { syncServerNodeReaction: () => {} },
        documents: { syncServerDocumentUpdate: () => {} },
      }) as WorkspaceService
    ) as unknown as {
      rootSynchronizers: Map<string, { nodeUpdates: { caughtUp: boolean } }>;
      isReadingFirst: (id: string) => boolean;
      loadReadRoot: (id: string) => Promise<void>;
      recordReadRoot: (id: string) => Promise<void>;
    };
    service.rootSynchronizers.set(rootId, { nodeUpdates: { caughtUp: false } });
    return service;
  };
  const first = start();
  await first.loadReadRoot(rootId);
  expect(first.isReadingFirst(rootId)).toBe(true);
  await first.recordReadRoot(rootId);
  expect(first.isReadingFirst(rootId)).toBe(false);

  const second = start();
  await second.loadReadRoot(rootId);
  expect(second.isReadingFirst(rootId)).toBe(false);
  expect(second.isReadingFirst(generateId(IdType.Space))).toBe(false);
});
