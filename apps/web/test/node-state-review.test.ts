import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { generateId, IdType, pageAttributesSchema } from '@colanode/core';
import type { SyncNodeUpdateData } from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const openDatabase = () => {
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite'
  ) as typeof import('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  return new Kysely<WorkspaceDatabaseSchema>({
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
};

const migrate = async (database: Kysely<WorkspaceDatabaseSchema>) => {
  const migration = await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  expect(migration.error).toBeUndefined();
};

const update = (
  nodeId: string,
  rootId: string,
  revision: string,
  data: Uint8Array
): SyncNodeUpdateData =>
  ({
    id: generateId(IdType.Update),
    nodeId,
    rootId,
    workspaceId: 'workspace',
    createdBy: 'author',
    createdAt: '2026-12-15T00:00:00.000Z',
    revision,
    data: encodeState(data),
    mergedUpdates: null,
  }) as SyncNodeUpdateData;

const buildWorkspace = (
  database: Kysely<WorkspaceDatabaseSchema>,
  post: unknown,
  fetchesNodeStates: boolean
) =>
  ({
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    account: { id: 'account', client: { post } },
    workspace: { name: 'Synthetic' },
    fetchesNodeStates,
    nodeCounters: { checkCountersForCreatedNode: async () => {} },
  }) as unknown as WorkspaceService;

it('keeps both changes when two devices change different things at once', async () => {
  const database = openDatabase();
  const rootId = generateId(IdType.Space);
  const nodeId = generateId(IdType.Page);

  // Where both devices start from.
  const base = new YDoc();
  base.update(pageAttributesSchema, {
    type: 'page',
    name: 'Page',
    parentId: rootId,
  });

  // One device renames it. The other sets a picture without ever having been
  // told about the rename: both changes are made against the same base.
  const renamer = new YDoc(base.getState());
  const rename = renamer.update(pageAttributesSchema, {
    type: 'page',
    name: 'Renamed',
    parentId: rootId,
  })!;

  const decorator = new YDoc(base.getState());
  const decorate = decorator.update(pageAttributesSchema, {
    type: 'page',
    name: 'Page',
    parentId: rootId,
    avatar: 'icon-1',
  })!;

  // The server holds the merge of everything it has been told so far.
  const server = new YDoc(base.getState());
  const post = vi.fn(() => ({
    json: async () => ({
      states: [
        { id: nodeId, revision: '1', state: encodeState(server.getState()) },
      ],
    }),
  }));

  const nodes = new NodeService(buildWorkspace(database, post, true));
  await migrate(database);

  await nodes.syncServerNodeUpdate(
    update(nodeId, rootId, '1', base.getState())
  );
  // Nothing has changed yet, so this device keeps no state for it.
  expect(
    await database.selectFrom('node_states').selectAll().execute()
  ).toEqual([]);

  server.applyUpdate(rename);
  await nodes.syncServerNodeUpdate(update(nodeId, rootId, '2', rename));

  // The rename needed the state this device had dropped, so it asked.
  expect(post).toHaveBeenCalled();

  server.applyUpdate(decorate);
  await nodes.syncServerNodeUpdate(update(nodeId, rootId, '3', decorate));

  const node = await database
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', nodeId)
    .executeTakeFirstOrThrow();

  // Neither change was lost, and neither overwrote the other.
  expect(JSON.parse(node.attributes)).toMatchObject({
    name: 'Renamed',
    avatar: 'icon-1',
  });
});

it('does not hold the space behind a node the server no longer has', async () => {
  const database = openDatabase();
  const rootId = generateId(IdType.Space);
  const goneId = generateId(IdType.Page);
  const nextId = generateId(IdType.Page);

  const gone = new YDoc();
  gone.update(pageAttributesSchema, {
    type: 'page',
    name: 'Deleted soon',
    parentId: rootId,
  });
  const change = gone.update(pageAttributesSchema, {
    type: 'page',
    name: 'Changed before it went',
    parentId: rootId,
  })!;

  // The node was deleted on the server, so it answers with no state for it.
  const post = vi.fn(() => ({ json: async () => ({ states: [] }) }));
  const nodes = new NodeService(buildWorkspace(database, post, true));
  await migrate(database);

  await nodes.syncServerNodeUpdate(
    update(goneId, rootId, '1', new YDoc(gone.getState()).getState())
  );

  // The update is skipped rather than retried forever: nothing is thrown.
  await nodes.syncServerNodeUpdate(update(goneId, rootId, '2', change));
  expect(post).toHaveBeenCalledTimes(1);

  // And the next node in the same space still lands.
  const other = new YDoc();
  other.update(pageAttributesSchema, {
    type: 'page',
    name: 'Still arrives',
    parentId: rootId,
  });
  await nodes.syncServerNodeUpdate(
    update(nextId, rootId, '3', other.getState())
  );

  const node = await database
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', nextId)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(node.attributes)).toMatchObject({ name: 'Still arrives' });
});

it('keeps every state on a server that cannot hand one back', async () => {
  const database = openDatabase();
  const rootId = generateId(IdType.Space);
  const nodeId = generateId(IdType.Page);

  const doc = new YDoc();
  doc.update(pageAttributesSchema, {
    type: 'page',
    name: 'first',
    parentId: rootId,
  });

  const post = vi.fn();
  const nodes = new NodeService(buildWorkspace(database, post, false));
  await migrate(database);

  await nodes.syncServerNodeUpdate(update(nodeId, rootId, '1', doc.getState()));

  // The only copy of the state is the one here, so it is kept.
  const states = await database.selectFrom('node_states').selectAll().execute();
  expect(states.map((state) => state.id)).toEqual([nodeId]);

  const rename = doc.update(pageAttributesSchema, {
    type: 'page',
    name: 'second',
    parentId: rootId,
  })!;
  await nodes.syncServerNodeUpdate(update(nodeId, rootId, '2', rename));

  // Nothing was ever asked of a server that has nothing to answer with.
  expect(post).not.toHaveBeenCalled();
  const node = await database
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', nodeId)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(node.attributes)).toMatchObject({ name: 'second' });
});
