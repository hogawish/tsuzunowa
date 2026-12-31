import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { NodeUpdateMutationHandler } from '@colanode/client/handlers/mutations/nodes/node-update';
import type { AppService } from '@colanode/client/services/app-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type { LocalNode } from '@colanode/client/types';
import {
  databaseAttributesSchema,
  databaseViewAttributesSchema,
  generateId,
  IdType,
  recordAttributesSchema,
  spaceAttributesSchema,
  type NodeAttributes,
  type SyncNodeUpdateData,
} from '@colanode/core';
import { decodeState, encodeState, YDoc } from '@colanode/crdt';
import { createNodesCollection } from '@colanode/ui/collections/nodes';

const spaceId = generateId(IdType.Space);
const databaseId = generateId(IdType.Database);
const viewId = generateId(IdType.DatabaseView);
const recordId = generateId(IdType.Record);

const start = {
  [spaceId]: {
    type: 'space',
    name: 'Space',
    visibility: 'private',
    collaborators: { member: 'admin' },
  },
  [databaseId]: {
    type: 'database',
    parentId: spaceId,
    name: 'Shots',
    fields: {
      note: { id: 'note', type: 'text', name: 'Note', index: 'a0' },
      tel: { id: 'tel', type: 'phone', name: 'Tel', index: 'a1' },
    },
  },
  [viewId]: {
    type: 'database_view',
    parentId: databaseId,
    name: 'Main',
    layout: 'table',
    index: 'a0',
    fields: { note: { id: 'note', width: 100 } },
  },
  [recordId]: {
    type: 'record',
    parentId: databaseId,
    databaseId,
    name: 'Row',
    avatar: 'icon-old',
    fields: {
      note: { type: 'text', value: 'note' },
      tel: { type: 'string', value: '0' },
    },
  },
} as Record<string, NodeAttributes>;
const schemas = {
  space: spaceAttributesSchema,
  database: databaseAttributesSchema,
  database_view: databaseViewAttributesSchema,
  record: recordAttributesSchema,
} as const;
const schemaOf = (id: string) =>
  schemas[start[id]!.type as keyof typeof schemas];

/**
 * The browser of one person: the real local database and the real worker code
 * for an edit. The server is one document per node.
 */
let arriving: (() => Promise<unknown>) | undefined;
const browser = async () => {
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

  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    account: { id: 'account', client: {} },
    workspace: { name: 'Synthetic' },
    fetchesNodeStates: false,
    role: 'owner',
    collaborations: { getGroupRoles: () => ({}) },
    mutations: { scheduleSync: () => {} },
    synchronizer: { catchUp: () => arriving?.() },
    nodeCounters: { checkCountersForCreatedNode: async () => {} },
  } as unknown as WorkspaceService & { nodes: NodeService };
  const service = new NodeService(workspace);
  Object.assign(workspace, { nodes: service });
  const handler = new NodeUpdateMutationHandler({
    getWorkspace: () => workspace,
  } as unknown as AppService);

  const server = new Map<string, YDoc>();
  let revision = 0;
  const deliver = (nodeId: string, data: Uint8Array) =>
    service.syncServerNodeUpdate({
      id: generateId(IdType.Update),
      nodeId,
      rootId: spaceId,
      workspaceId: 'workspace',
      createdBy: 'other',
      createdAt: '2026-12-15T00:00:00.000Z',
      revision: String(++revision),
      data: encodeState(data),
      mergedUpdates: null,
    } as SyncNodeUpdateData);
  for (const [id, attributes] of Object.entries(start)) {
    const doc = new YDoc();
    doc.update(schemaOf(id), attributes);
    server.set(id, doc);
    await deliver(id, doc.getState());
  }

  vi.stubGlobal('colanode', {
    executeQuery: async () =>
      Object.entries(start).map(([id, attributes]) => ({
        ...structuredClone(attributes),
        id,
        rootId: spaceId,
        createdAt: '2026-01-01T00:00:00.000Z',
        createdBy: 'other',
        updatedAt: null,
        updatedBy: null,
        localRevision: '0',
        serverRevision: '0',
      })),
    executeMutation: async (input: never) => ({
      success: true,
      output: await handler.handleMutation(input),
    }),
  });
  vi.stubGlobal('eventBus', { subscribe: () => 'id', unsubscribe: () => {} });
  const nodes = createNodesCollection('member');
  await nodes.preload();

  return {
    /** An edit on the screen, which still shows what was there at the start. */
    edit: async <T extends LocalNode>(
      id: string,
      change: (node: T) => void
    ) => {
      await nodes.update(id, (draft) => change(draft as unknown as T))
        .isPersisted.promise;
    },
    /** Someone else's change. It arrives here only when `deliver` is called. */
    other: (id: string, change: (node: never) => void) => {
      const doc = server.get(id)!;
      const attributes = structuredClone(doc.getObject<NodeAttributes>());
      change(attributes as never);
      const update = doc.update(schemaOf(id), attributes)!;
      return { deliver: () => deliver(id, update) };
    },
    /** What everybody has once the server took what this browser sent. */
    settled: async (id: string) => {
      const doc = server.get(id)!;
      const sent = await database.selectFrom('mutations').selectAll().execute();
      for (const { data } of sent) {
        const { nodeId, data: update } = JSON.parse(data);
        if (nodeId === id) doc.applyUpdate(decodeState(update));
      }
      return doc.getObject();
    },
    close: async () => {
      await nodes.cleanup();
      await database.destroy();
      vi.unstubAllGlobals();
    },
  };
};

type Edit = (node: never) => void;
const edits: [string, string, Edit, Edit, object][] = [
  [
    'two columns of a row',
    recordId,
    (row: { fields: Record<string, object> }) =>
      (row.fields.note = { type: 'text', value: 'mine' }),
    (row: { fields: Record<string, object> }) =>
      (row.fields.tel = { type: 'string', value: '1' }),
    { fields: { note: { value: 'mine' }, tel: { value: '1' } } },
  ],
  [
    'the name of a row and a column',
    recordId,
    (row: { name: string }) => (row.name = 'Mine'),
    (row: { fields: Record<string, object> }) =>
      (row.fields.tel = { type: 'string', value: '1' }),
    { name: 'Mine', fields: { tel: { value: '1' } } },
  ],
  [
    'the icon of a row and its name',
    recordId,
    (row: { avatar: string }) => (row.avatar = 'icon-mine'),
    (row: { name: string }) => (row.name = 'Theirs'),
    { avatar: 'icon-mine', name: 'Theirs' },
  ],
  [
    'the names of two columns of a database',
    databaseId,
    (db: { fields: Record<string, { name: string }> }) =>
      (db.fields.note!.name = 'Mine'),
    (db: { fields: Record<string, { name: string }> }) =>
      (db.fields.tel!.name = 'Theirs'),
    { fields: { note: { name: 'Mine' }, tel: { name: 'Theirs' } } },
  ],
  [
    'the name of a database and a new column',
    databaseId,
    (db: { name: string }) => (db.name = 'Mine'),
    (db: { fields: Record<string, object> }) =>
      (db.fields.more = {
        id: 'more',
        type: 'text',
        name: 'More',
        index: 'a2',
      }),
    { name: 'Mine', fields: { more: { name: 'More' } } },
  ],
  [
    'the width of a column in a view and a sort',
    viewId,
    (view: { fields: Record<string, { width: number }> }) =>
      (view.fields.note!.width = 200),
    (view: { sorts: object }) =>
      (view.sorts = { s: { id: 's', fieldId: 'note', direction: 'asc' } }),
    { fields: { note: { width: 200 } }, sorts: { s: { fieldId: 'note' } } },
  ],
];

it.each(edits)(
  'keeps both changes: %s',
  async (_, id, mine, theirs, expected) => {
    const here = await browser();
    // It arrives while the edit is still open on the screen.
    await here.other(id, theirs).deliver();
    await here.edit(id, mine);
    expect(await here.settled(id)).toMatchObject(expected);
    await here.close();
  }
);

it.each(edits)(
  'keeps both changes made while this browser was offline: %s',
  async (_, id, mine, theirs, expected) => {
    const here = await browser();
    const change = here.other(id, theirs);
    await here.edit(id, mine);
    await change.deliver();
    expect(await here.settled(id)).toMatchObject(expected);
    await here.close();
  }
);

it('keeps the ids both added to a list, and leaves out what one removed', async () => {
  const here = await browser();
  const tags =
    (...value: string[]): Edit =>
    (row: { fields: Record<string, object> }) =>
      (row.fields.tags = { type: 'string_array', value });
  await here.edit(recordId, tags('a', 'b'));
  await here.settled(recordId);
  await here.other(recordId, tags('a', 'b', 'theirs')).deliver();
  await here.edit(recordId, tags('b', 'mine'));
  expect(await here.settled(recordId)).toMatchObject({
    fields: { tags: { value: ['b', 'theirs', 'mine'] } },
  });
  await here.close();
});

it('keeps what both typed into different places of a cell', async () => {
  const here = await browser();
  const note =
    (value: string): Edit =>
    (row: { fields: Record<string, object> }) =>
      (row.fields.note = { type: 'text', value });
  await here.edit(recordId, note('note'));
  await here.settled(recordId);
  await here.other(recordId, note('theirs note')).deliver();
  await here.edit(recordId, note('note mine'));
  expect(await here.settled(recordId)).toMatchObject({
    fields: { note: { value: 'theirs note mine' } },
  });
  await here.close();
});

it('never makes a text that nobody wrote of a cell somebody else replaces', async () => {
  const here = await browser();
  const note =
    (value: string): Edit =>
    (row: { fields: Record<string, object> }) =>
      (row.fields.note = { type: 'text', value });
  await here.edit(recordId, note('自分が'));
  await here.settled(recordId);
  await here.other(recordId, note('相手が書いた')).deliver();
  await here.edit(recordId, note('自分が書いた'));
  expect(await here.settled(recordId)).toMatchObject({
    fields: { note: { value: '自分が書いた' } },
  });
  await here.close();
});

it('makes a write that may have been cut off once, and not over what came since', async () => {
  const mine = await browser();
  const before = start[recordId]!;
  const again = (unlessChangedSince: string) =>
    window.colanode.executeMutation({
      type: 'node.update',
      userId: 'member',
      nodeId: recordId,
      before,
      attributes: { ...before, name: 'Mine' } as NodeAttributes,
      unlessChangedSince,
    });
  const left = '2026-12-14T00:00:00.000Z';
  await again(left);
  await again(left);
  expect(await mine.settled(recordId)).toMatchObject({ name: 'Mine' });

  // Somebody saw it and put the old name back, which arrives just now.
  arriving = mine.other(
    recordId,
    (row: { name: string }) => (row.name = 'Row')
  ).deliver;
  await again(left);
  arriving = undefined;
  expect(await mine.settled(recordId)).toMatchObject({ name: 'Row' });
  await mine.close();
});

it('empties a cell when each took out the half the other left', async () => {
  const here = await browser();
  const cells =
    (note: string, ...tags: string[]): Edit =>
    (row: { fields: Record<string, object> }) => {
      row.fields.note = { type: 'text', value: note };
      row.fields.tags = { type: 'string_array', value: tags };
    };
  await here.edit(recordId, cells('ab', 'x', 'y'));
  await here.settled(recordId);
  await here.other(recordId, cells('a', 'x')).deliver();
  await here.edit(recordId, cells('b', 'y'));
  expect(await here.settled(recordId)).toHaveProperty('fields', {
    tel: { type: 'string', value: '0' },
  });
  await here.close();
});
