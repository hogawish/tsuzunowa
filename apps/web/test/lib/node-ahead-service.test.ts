import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { NodeAheadService } from '@colanode/client/services/workspaces/node-ahead-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  generateId,
  IdType,
  recordAttributesSchema,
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

  const server = { nodes: [] as DatabaseAheadNode[], down: false };
  let reached = () => {};
  const post = vi.fn((_path: string, _options: { json: object }) => ({
    json: async () => {
      reached();
      if (server.down) throw new Error('offline');
      return { nodes: server.nodes };
    },
  }));
  const access = { granted: true };
  const reading = new Set([rootId]);
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'owner',
    accountId: 'account',
    account: {
      server: { keepsDeleted: false },
      client: { post },
    },
    collaborations: {
      getCollaboration: () => (access.granted ? {} : undefined),
    },
    nodeCounters: {
      checkCountersForCreatedNode: async () => {},
      checkCountersForDeletedNode: async () => {},
    },
  } as unknown as WorkspaceService;
  const service = new NodeAheadService(workspace);
  Object.assign(workspace, {
    nodes: new NodeService(workspace),
    nodeAhead: service,
    synchronizer: {
      isReadingFirst: (id: string) => reading.has(id),
      isReadingAnyFirst: () => reading.size > 0,
    },
  });
  const held = async () =>
    (await database.selectFrom('nodes').select('id').execute()).map(
      (row) => row.id
    );
  return {
    database,
    workspace,
    service,
    server,
    post,
    access,
    reading,
    held,
    onRequest: (listener: () => void) => (reached = listener),
  };
};

let f: Awaited<ReturnType<typeof build>>;
beforeEach(async () => {
  f = await build();
});
afterEach(() => f.database.destroy());

it('puts an opened node here before the stream, which then passes over it', async () => {
  const node = buildRow(5, 90);
  f.server.nodes = [node.ahead];
  expect(await f.service.fetch(node.id)).toEqual({ status: 'ready' });
  expect(f.post).toHaveBeenCalledWith('v1/workspaces/workspace/node-ahead', {
    json: { nodeId: node.id },
  });
  for (const update of node.stream)
    await f.workspace.nodes.syncServerNodeUpdate(update);
  const stored = await f.database
    .selectFrom('nodes')
    .select(['id', 'server_revision', 'attributes'])
    .execute();
  expect(stored).toHaveLength(1);
  expect(String(stored[0]!.server_revision)).toBe('90');
  expect(JSON.parse(stored[0]!.attributes).name).toBe('second');
  // Where the stream has read to is its own business.
  expect(await f.database.selectFrom('cursors').selectAll().execute()).toEqual(
    []
  );
});

it('asks once for a node that several places wait for', async () => {
  const node = buildRow(1, 10);
  f.server.nodes = [node.ahead];
  await Promise.all([f.service.fetch(node.id), f.service.fetch(node.id)]);
  expect(f.post).toHaveBeenCalledTimes(1);
});

it('asks for nothing when no space is being read for the first time', async () => {
  f.reading.clear();
  expect(await f.service.fetch('node')).toEqual({ status: 'skipped' });
  expect(f.post).not.toHaveBeenCalled();
});

it('can be asked again after no answer', async () => {
  const node = buildRow(1, 10);
  f.server.nodes = [node.ahead];
  f.server.down = true;
  expect(await f.service.fetch(node.id)).toEqual({ status: 'failed' });
  f.server.down = false;
  expect(await f.service.fetch(node.id)).toEqual({ status: 'ready' });
  expect(await f.held()).toEqual([node.id]);
});

it('writes nothing for a node the reader may not see', async () => {
  expect(await f.service.fetch('node')).toEqual({ status: 'ready' });
  expect(await f.held()).toEqual([]);
});

it.each(['lost', 'taken back', 'read already', 'mixed'])(
  'writes nothing when the space is %s meanwhile',
  async (how) => {
    const node = buildRow(1, 10);
    f.server.nodes = [node.ahead];
    f.onRequest(() => {
      if (how === 'lost') f.access.granted = false;
      if (how === 'taken back') f.service.invalidate(rootId);
      if (how === 'read already') {
        f.reading.clear();
        f.reading.add('other');
      }
      if (how === 'mixed')
        f.server.nodes = [
          node.ahead,
          { ...buildRow(1, 10).ahead, rootId: 'other' },
        ];
    });
    expect(await f.service.fetch(node.id)).toEqual({ status: 'failed' });
    expect(await f.held()).toEqual([]);
  }
);

it('does not bring back a node deleted while the answer was on its way', async () => {
  const node = buildRow(1, 10);
  f.server.nodes = [node.ahead];
  const pending = f.service.fetch(node.id);
  await f.workspace.nodes.syncServerNodeDelete({
    id: node.id,
    rootId,
    workspaceId: 'workspace',
    deletedAt: createdAt,
    deletedBy: 'owner',
    revision: '11',
  });
  expect(await pending).toEqual({ status: 'failed' });
  expect(await f.held()).toEqual([]);
});
