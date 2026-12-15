import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  fileAttributesSchema,
  FileStatus,
  generateId,
  IdType,
  pageAttributesSchema,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const build = () => {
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
  const post = vi.fn();
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    account: {
      id: 'account',
      app: {},
      client: { post },
      socket: { isConnected: () => true, send: () => true },
    },
    workspace: { name: 'Synthetic' },
    nodeCounters: { checkCountersForCreatedNode: async () => {} },
  } as unknown as WorkspaceService;
  return { database, post, nodes: new NodeService(workspace) };
};

// One document per node, so a later update is a real continuation of the
// earlier one rather than a second opinion about the same field.
const writer = (nodeId: string, rootId: string) => {
  const ydoc = new YDoc();
  return (revision: string, name: string) => {
    const delta = ydoc.update(pageAttributesSchema, {
      type: 'page',
      name,
      parentId: rootId,
    });
    return {
      id: generateId(IdType.Update),
      nodeId,
      rootId,
      workspaceId: 'workspace',
      createdBy: 'author',
      createdAt: '2026-12-15T00:00:00.000Z',
      revision,
      data: encodeState(delta!),
      mergedUpdates: null,
    };
  };
};

const migrate = async (database: Kysely<WorkspaceDatabaseSchema>) => {
  const migration = await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  expect(migration.error).toBeUndefined();
};

it('asks only for what this device is missing, and applies it', async () => {
  const { database, post, nodes } = build();
  await migrate(database);

  const rootId = generateId(IdType.Space);
  const nodeId = generateId(IdType.Page);
  const write = writer(nodeId, rootId);
  await nodes.syncServerNodeUpdate(write('1', 'first'));

  const later = write('2', 'second');
  post.mockReturnValue({ json: async () => ({ updates: [later] }) });

  await nodes.catchUpNodes([nodeId]);

  // The revision already applied is sent, so the server returns nothing else.
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0]![1].json).toEqual({
    nodes: [{ id: nodeId, after: '1' }],
  });

  const node = await database
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', nodeId)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(node.attributes)).toMatchObject({ name: 'second' });
  // SQLite hands the column back as a number here.
  expect(String(node.server_revision)).toBe('2');
});

it('asks from the start for a node this device does not hold', async () => {
  const { database, post, nodes } = build();
  await migrate(database);

  const rootId = generateId(IdType.Space);
  const nodeId = generateId(IdType.Page);
  post.mockReturnValue({
    json: async () => ({ updates: [writer(nodeId, rootId)('7', 'arrived')] }),
  });

  await nodes.catchUpNodes([nodeId]);

  expect(post.mock.calls[0]![1].json).toEqual({
    nodes: [{ id: nodeId, after: '0' }],
  });
  const node = await database
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', nodeId)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(node.attributes)).toMatchObject({ name: 'arrived' });
});

it('leaves the node to the stream when the server cannot be reached', async () => {
  const { database, post, nodes } = build();
  await migrate(database);

  const rootId = generateId(IdType.Space);
  const nodeId = generateId(IdType.Page);
  await nodes.syncServerNodeUpdate(writer(nodeId, rootId)('1', 'first'));
  post.mockImplementation(() => {
    throw new Error('Synthetic network failure');
  });

  // Nothing is thrown: this only saves the reader a wait.
  await nodes.catchUpNodes([nodeId]);

  const node = await database
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', nodeId)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(node.attributes)).toMatchObject({ name: 'first' });
});

it('asks for nothing when there is nothing to ask about', async () => {
  const { database, post, nodes } = build();
  await migrate(database);
  await nodes.catchUpNodes([]);
  expect(post).not.toHaveBeenCalled();
});

it('brings a file on the open page up to date along with the page', async () => {
  const { database, post, nodes } = build();
  await migrate(database);

  const rootId = generateId(IdType.Space);
  const pageId = generateId(IdType.Page);
  const fileId = generateId(IdType.File);

  await nodes.syncServerNodeUpdate(writer(pageId, rootId)('4', 'Open page'));

  // The file arrived with the page, pending: its bytes are not there yet, so
  // the page shows a placeholder where the picture belongs.
  const file = new YDoc();
  const pending = file.update(fileAttributesSchema, {
    type: 'file',
    subtype: 'image',
    parentId: pageId,
    name: 'diagram.png',
    originalName: 'diagram.png',
    mimeType: 'image/png',
    extension: '.png',
    size: 1024,
    version: '1',
    status: FileStatus.Pending,
  });
  await nodes.syncServerNodeUpdate({
    id: generateId(IdType.Update),
    nodeId: fileId,
    rootId,
    workspaceId: 'workspace',
    createdBy: 'author',
    createdAt: '2026-12-15T00:00:00.000Z',
    revision: '5',
    data: encodeState(pending!),
    mergedUpdates: null,
  });

  // The server has it ready, several revisions down the space's order.
  const ready = file.update(fileAttributesSchema, {
    type: 'file',
    subtype: 'image',
    parentId: pageId,
    name: 'diagram.png',
    originalName: 'diagram.png',
    mimeType: 'image/png',
    extension: '.png',
    size: 1024,
    version: '1',
    status: FileStatus.Ready,
  });
  post.mockReturnValue({
    json: async () => ({
      updates: [
        {
          id: generateId(IdType.Update),
          nodeId: fileId,
          rootId,
          workspaceId: 'workspace',
          createdBy: 'author',
          createdAt: '2026-12-15T00:00:00.000Z',
          revision: '900',
          data: encodeState(ready!),
          mergedUpdates: null,
        },
      ],
    }),
  });

  await nodes.catchUpOpenNode(pageId);

  // The page is opened, so the page and what hangs on it are both asked for.
  expect(post.mock.calls[0]![1].json).toEqual({
    nodes: [
      { id: pageId, after: '4' },
      { id: fileId, after: '5' },
    ],
  });

  const node = await database
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', fileId)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(node.attributes)).toMatchObject({
    status: FileStatus.Ready,
  });
});

it('does not apply again what it has already been handed', async () => {
  const { database, post, nodes } = build();
  await migrate(database);

  const rootId = generateId(IdType.Space);
  const nodeId = generateId(IdType.Page);
  const write = writer(nodeId, rootId);
  await nodes.syncServerNodeUpdate(write('1', 'first'));

  // What a cut answer hands over, and what the stream then re-sends: the
  // same update, arriving twice.
  const second = write('2', 'second');
  post.mockReturnValue({ json: async () => ({ updates: [second] }) });
  await nodes.catchUpOpenNode(nodeId);
  await nodes.syncServerNodeUpdate(second);

  // Applying it twice would take the document somewhere the server never
  // went; the revision it already holds is what stops that.
  const node = await database
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', nodeId)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(node.attributes)).toMatchObject({ name: 'second' });
  expect(String(node.server_revision)).toBe('2');

  const updates = await database
    .selectFrom('node_updates')
    .selectAll()
    .where('node_id', '=', nodeId)
    .execute();
  expect(updates).toHaveLength(0);
});
