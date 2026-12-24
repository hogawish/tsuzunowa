import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  generateId,
  IdType,
  pageAttributesSchema,
  type PageAttributes,
  type SpaceAttributes,
  type SyncNodeUpdateData,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const openDatabase = () => {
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

  return database;
};

it('fetches a node state from the server when an update needs one', async () => {
  const database = openDatabase();
  const rootId = generateId(IdType.Space);
  const nodeId = generateId(IdType.Page);

  // What the server would answer with: the node's whole update chain merged.
  const server = new YDoc();
  server.update(pageAttributesSchema, {
    type: 'page',
    name: 'first',
    parentId: rootId,
  });
  const create = server.getState();

  const post = vi.fn((_url: string, options: { json: { ids: string[] } }) => ({
    json: async () => ({
      states: options.json.ids
        .filter((id) => id === nodeId)
        .map((id) => ({
          id,
          revision: '2',
          state: encodeState(server.getState()),
        })),
    }),
  }));

  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    account: { id: 'account', client: { post } },
    workspace: { name: 'Synthetic' },
    // A server that hands a node state back on request.
    fetchesNodeStates: true,
    nodeCounters: { checkCountersForCreatedNode: async () => {} },
  } as unknown as WorkspaceService;

  const nodes = new NodeService(workspace);
  const update = (revision: string, data: Uint8Array): SyncNodeUpdateData =>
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

  try {
    const migration = await new Migrator({
      db: database,
      provider: { getMigrations: async () => workspaceDatabaseMigrations },
    }).migrateToLatest();
    expect(migration.error).toBeUndefined();

    await nodes.syncServerNodeUpdate(update('1', create));

    // Nothing reads a state until the node changes, so none was kept.
    expect(
      await database.selectFrom('node_states').selectAll().execute()
    ).toEqual([]);
    expect(post).not.toHaveBeenCalled();

    // The second update is a change to that state, which is no longer here.
    const rename = server.update(pageAttributesSchema, {
      type: 'page',
      name: 'second',
      parentId: rootId,
    });
    expect(rename).toBeTruthy();
    await nodes.syncServerNodeUpdate(update('2', rename!));

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]![1].json.ids).toEqual([nodeId]);

    const node = await database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', nodeId)
      .executeTakeFirstOrThrow();

    // The name moved, and nothing else was rewritten along the way.
    expect(JSON.parse(node.attributes)).toMatchObject({
      type: 'page',
      name: 'second',
      parentId: rootId,
    });
  } finally {
    await database.destroy();
  }
});

it('leaves an update unapplied when the state cannot be read', async () => {
  const database = openDatabase();
  const rootId = generateId(IdType.Space);
  const nodeId = generateId(IdType.Page);

  const server = new YDoc();
  server.update(pageAttributesSchema, {
    type: 'page',
    name: 'first',
    parentId: rootId,
  });
  const create = server.getState();

  const post = vi.fn(() => ({
    json: async () => {
      throw new Error('offline');
    },
  }));

  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    account: { id: 'account', client: { post } },
    workspace: { name: 'Synthetic' },
    // A server that hands a node state back on request.
    fetchesNodeStates: true,
    nodeCounters: { checkCountersForCreatedNode: async () => {} },
  } as unknown as WorkspaceService;

  const nodes = new NodeService(workspace);
  const update = (revision: string, data: Uint8Array): SyncNodeUpdateData =>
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

  try {
    await new Migrator({
      db: database,
      provider: { getMigrations: async () => workspaceDatabaseMigrations },
    }).migrateToLatest();

    await nodes.syncServerNodeUpdate(update('1', create));

    const rename = server.update(pageAttributesSchema, {
      type: 'page',
      name: 'second',
      parentId: rootId,
    });

    // The stream is told, rather than the node being rewritten from the
    // change alone or the change being dropped.
    await expect(
      nodes.syncServerNodeUpdate(update('2', rename!))
    ).rejects.toThrow(/state of node/);

    const node = await database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', nodeId)
      .executeTakeFirstOrThrow();

    expect(JSON.parse(node.attributes)).toMatchObject({ name: 'first' });
  } finally {
    await database.destroy();
  }
});

it.each([
  ['the server is out of reach', () => Promise.reject(new Error('offline'))],
  ['the server does not know it yet', async () => ({ states: [] })],
])('changes a node that was made here while %s', async (_, json) => {
  const database = openDatabase();
  const post = vi.fn(() => ({ json }));
  const nodes = new NodeService({
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    role: 'owner',
    account: { id: 'account', client: { post } },
    collaborations: { getGroupRoles: () => ({}) },
    mutations: { scheduleSync: vi.fn() },
    fetchesNodeStates: true,
  } as unknown as WorkspaceService);
  const spaceId = generateId(IdType.Space);
  const pageId = generateId(IdType.Page);

  try {
    await new Migrator({
      db: database,
      provider: { getMigrations: async () => workspaceDatabaseMigrations },
    }).migrateToLatest();
    await nodes.insertNode(spaceId, {
      type: 'space',
      name: 'Space',
      collaborators: { member: 'admin' },
      visibility: 'private',
    } as SpaceAttributes);
    await nodes.insertNode(pageId, {
      type: 'page',
      name: 'first',
      parentId: spaceId,
    });
    for (const name of ['second', 'third'])
      expect(
        await nodes.updateNode<PageAttributes>(pageId, (page) => ({
          ...page,
          name,
        }))
      ).toBe('success');

    // What is sent makes the same page elsewhere, one change after another.
    const updates = await database
      .selectFrom('node_updates')
      .selectAll()
      .where('node_id', '=', pageId)
      .orderBy('id')
      .execute();
    const elsewhere = new YDoc();
    const seen = updates.map(({ data }) => {
      elsewhere.applyUpdate(data);
      return elsewhere.getObject();
    });
    expect(seen).toEqual(
      ['first', 'second', 'third'].map((name) => ({
        type: 'page',
        name,
        parentId: spaceId,
      }))
    );
    expect(post).not.toHaveBeenCalled();
  } finally {
    await database.destroy();
  }
});
