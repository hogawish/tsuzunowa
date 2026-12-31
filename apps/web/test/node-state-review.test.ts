import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { eventBus } from '@colanode/client/lib/event-bus';
import type { AppService } from '@colanode/client/services/app-service';
import { ServerService } from '@colanode/client/services/server-service';
import {
  MissingNodeStateError,
  NodeService,
} from '@colanode/client/services/workspaces/node-service';
import { Synchronizer } from '@colanode/client/services/workspaces/synchronizer';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  generateId,
  IdType,
  pageAttributesSchema,
  spaceAttributesSchema,
} from '@colanode/core';
import type {
  SyncNodeUpdateData,
  SynchronizerInputMessage,
} from '@colanode/core';
import { decodeState, encodeState, YDoc } from '@colanode/crdt';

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
    role: 'owner',
    collaborations: { getGroupRoles: () => ({}) },
    mutations: { scheduleSync: () => {} },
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

it('does not undo a change it has not seen when it edits a node whose state it fetched', async () => {
  const database = openDatabase();
  const spaceId = generateId(IdType.Space);
  const pageId = generateId(IdType.Page);

  const space = new YDoc();
  space.update(spaceAttributesSchema, {
    type: 'space',
    name: 'Space',
    visibility: 'private',
    collaborators: { member: 'admin' },
  });

  const page = new YDoc();
  page.update(pageAttributesSchema, {
    type: 'page',
    name: 'Page',
    avatar: 'icon-old',
    parentId: spaceId,
  });

  // The server holds the page as it really is. A second device has already
  // changed the icon there; this device has not been told yet.
  const server = new YDoc(page.getState());
  const post = vi.fn((_url: string, options: { json: { ids: string[] } }) => ({
    json: async () => ({
      states: options.json.ids
        .filter((id) => id === pageId)
        .map((id) => ({
          id,
          revision: '2',
          state: encodeState(server.getState()),
        })),
    }),
  }));

  const nodes = new NodeService(buildWorkspace(database, post, true));
  await migrate(database);

  await nodes.syncServerNodeUpdate(
    update(spaceId, spaceId, '1', space.getState())
  );
  await nodes.syncServerNodeUpdate(
    update(pageId, spaceId, '2', page.getState())
  );

  // Nothing has changed here, so this device keeps no state for the page.
  expect(
    await database
      .selectFrom('node_states')
      .select('id')
      .where('id', '=', pageId)
      .execute()
  ).toEqual([]);

  server.update(pageAttributesSchema, {
    type: 'page',
    name: 'Page',
    avatar: 'icon-new',
    parentId: spaceId,
  });

  // This device changes only the title.
  const result = await nodes.updateNode(pageId, (attributes) => ({
    ...attributes,
    name: 'Renamed',
  }));
  expect(result).toEqual('success');
  expect(await nodes.settleNodeEdits()).toBe(true);
  expect(post).toHaveBeenCalled();

  const mutations = await database
    .selectFrom('mutations')
    .selectAll()
    .execute();
  expect(mutations).toHaveLength(1);

  // What the server will make of the change this device sent.
  const merged = new YDoc(server.getState());
  merged.applyUpdate(decodeState(JSON.parse(mutations[0]!.data).data));

  expect(merged.getObject()).toMatchObject({
    name: 'Renamed',
    avatar: 'icon-new',
  });
});

it('waits rather than guesses when the route is rolled back under a device that pruned', async () => {
  const database = openDatabase();
  const rootId = generateId(IdType.Space);
  const keptId = generateId(IdType.Page);
  const droppedId = generateId(IdType.Page);

  const space = new YDoc();
  space.update(spaceAttributesSchema, {
    type: 'space',
    name: 'Space',
    visibility: 'private',
    collaborators: { member: 'admin' },
  });

  const kept = new YDoc();
  kept.update(pageAttributesSchema, {
    type: 'page',
    name: 'Edited here',
    parentId: rootId,
  });

  const dropped = new YDoc();
  dropped.update(pageAttributesSchema, {
    type: 'page',
    name: 'Changed elsewhere',
    parentId: rootId,
  });

  // The device has dropped the states of everything it was only reading, and
  // the server it did that against no longer answers for them.
  const post = vi.fn();
  const workspace = buildWorkspace(database, post, false);
  const nodes = new NodeService(workspace);
  await migrate(database);

  await nodes.syncServerNodeUpdate(
    update(rootId, rootId, '1', space.getState())
  );
  await nodes.syncServerNodeUpdate(
    update(keptId, rootId, '1', kept.getState())
  );
  await nodes.syncServerNodeUpdate(
    update(droppedId, rootId, '2', dropped.getState())
  );

  // A node this device has changed keeps its state, so it still edits.
  expect(
    await nodes.updateNode(keptId, (attributes) => ({
      ...attributes,
      name: 'Edited offline',
    }))
  ).toEqual('success');
  const queued = await database.selectFrom('mutations').selectAll().execute();
  expect(queued).toHaveLength(1);

  // The states this device dropped are gone, so a change to one of those
  // nodes cannot be applied. It is held for a retry, not skipped: the route
  // may come back, and the update must not be lost in the meantime.
  await database
    .deleteFrom('node_states')
    .where('id', '=', droppedId)
    .execute();
  const change = dropped.update(pageAttributesSchema, {
    type: 'page',
    name: 'Changed again',
    parentId: rootId,
  })!;
  await expect(
    nodes.syncServerNodeUpdate(update(droppedId, rootId, '3', change))
  ).rejects.toThrow(MissingNodeStateError);

  // A local edit of such a node waits rather than writing over its state.
  expect(
    await nodes.updateNode(droppedId, (attributes) => ({
      ...attributes,
      name: 'Edited offline too',
    }))
  ).toEqual('success');

  // Nothing was asked of a server that cannot answer, and the change already
  // queued is still waiting to be sent.
  expect(post).not.toHaveBeenCalled();
  expect(await database.selectFrom('mutations').selectAll().execute()).toEqual([
    ...queued,
    expect.objectContaining({ type: 'node.edit' }),
  ]);
  const node = await database
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', droppedId)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(node.attributes)).toMatchObject({
    name: 'Edited offline too',
  });
});

it('holds the sync cursor after a rollback before the first cleanup and applies the same updates on reconnect', async () => {
  const database = openDatabase();
  const rootId = generateId(IdType.Space);
  const nodeId = generateId(IdType.Page);
  const server = new YDoc();
  server.update(pageAttributesSchema, {
    type: 'page',
    name: 'Before rollback',
    parentId: rootId,
  });
  const initial = update(nodeId, rootId, '1', server.getState());
  const baseState = initial.data;
  const after = server.update(pageAttributesSchema, {
    type: 'page',
    name: 'Changed on the old API',
    parentId: rootId,
  })!;
  const other = new YDoc();
  other.update(pageAttributesSchema, {
    type: 'page',
    name: 'Later update',
    parentId: rootId,
  });

  const send = vi.fn((_message: SynchronizerInputMessage) => true);
  const post = vi.fn(() => ({
    json: async () => ({
      states: [{ id: nodeId, revision: '1', state: baseState }],
    }),
  }));
  const workspace = buildWorkspace(database, post, true);
  let capable = true;
  Object.defineProperty(workspace, 'fetchesNodeStates', { get: () => capable });
  Object.assign(workspace.account, {
    app: {},
    socket: { isConnected: () => true, send },
  });
  const nodes = new NodeService(workspace);
  const start = () => {
    const sync = new Synchronizer(
      workspace,
      { type: 'node.updates', rootId },
      'rollback.node.updates',
      (data) => nodes.syncServerNodeUpdate(data)
    );
    sync.onBatch = (items) =>
      nodes.prepareNodeStates(items.map((item) => item.nodeId));
    return sync;
  };
  let sync = start();
  const receive = async (...updates: SyncNodeUpdateData[]) => {
    eventBus.publish({
      type: 'account.connection.message.received',
      accountId: workspace.accountId,
      message: {
        type: 'synchronizer.output',
        userId: workspace.userId,
        id: send.mock.lastCall![0].id,
        items: updates.map((data) => ({ cursor: data.revision, data })),
      },
    });
    await (sync as unknown as { processing: Promise<void> }).processing;
  };
  const cursor = async () =>
    String(
      (
        await database
          .selectFrom('cursors')
          .select('value')
          .executeTakeFirstOrThrow()
      ).value
    );
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await migrate(database);
    await sync.init();
    await receive(initial);
    expect(await cursor()).toBe('1');
    // The first startup has no saved pruning marker. Initial sync already
    // omitted the node's state while the capable server was available.
    expect(
      await database.selectFrom('node_states').selectAll().execute()
    ).toEqual([]);

    capable = false;
    const batch = [
      update(nodeId, rootId, '2', after),
      update(generateId(IdType.Page), rootId, '3', other.getState()),
    ];
    await receive(...batch);
    expect(await cursor()).toBe('1');
    expect(await database.selectFrom('nodes').select('id').execute()).toEqual([
      { id: nodeId },
    ]);
    expect(post).not.toHaveBeenCalled();
    await sync.close();

    capable = true;
    sync = start();
    await sync.init();
    expect(send.mock.lastCall![0].cursor).toBe('1');
    await receive(...batch);
    expect(await cursor()).toBe('3');
    const rows = await database
      .selectFrom('nodes')
      .select('attributes')
      .orderBy('server_revision')
      .execute();
    expect(rows.map(({ attributes }) => JSON.parse(attributes).name)).toEqual([
      'Changed on the old API',
      'Later update',
    ]);
    expect(post).toHaveBeenCalledOnce();
  } finally {
    await sync.close();
    warn.mockRestore();
    await database.destroy();
  }
});

it('requires fresh server capability before pruning even when the cached flag is enabled', async () => {
  const server = new ServerService({} as AppService, {
    domain: 'tsuzunowa.test',
    name: 'Synthetic',
    avatar: '',
    attributes: JSON.stringify({ nodeStates: true }),
    version: '0.4.7',
    created_at: '2026-12-15T00:00:00.000Z',
    synced_at: '2026-12-15T00:00:00.000Z',
  });
  const fetchConfig = vi
    .spyOn(ServerService, 'fetchServerConfig')
    .mockResolvedValue(null);
  try {
    expect(server.server.attributes.nodeStates).toBe(true);
    expect(
      await Promise.all([
        server.confirmNodeStatesAtStartup(),
        server.confirmNodeStatesAtStartup(),
      ])
    ).toEqual([false, false]);
    expect(fetchConfig).toHaveBeenCalledOnce();
    expect(fetchConfig).toHaveBeenCalledWith(
      server.configUrl,
      expect.objectContaining({ cache: 'no-store' }),
      expect.objectContaining({ onWait: expect.any(Function) })
    );
    expect(server.server.attributes.nodeStates).toBeUndefined();
  } finally {
    fetchConfig.mockRestore();
  }
});
