import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { DocumentService } from '@colanode/client/services/workspaces/document-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  type Block,
  BODY_FORM,
  generateId,
  IdType,
  type NodeCatchUpInput,
  type NodeCatchUpUpdate,
  type PageAttributes,
  pageAttributesSchema,
  type RichTextContent,
  richTextContentSchema,
  spaceAttributesSchema,
  type SyncDocumentUpdateData,
  type SyncNodeUpdateData,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const spaceId = generateId(IdType.Space);

/** The server's rows, and its answer to a request for them. */
const createServer = () => {
  const rows: NodeCatchUpUpdate[] = [];
  const docs = new Map<string, YDoc>();
  const unreadable = new Set<string>();
  const state = { isReachable: true, pageSize: 200 };
  const answer = ({ nodes }: NodeCatchUpInput) => ({
    updates: rows
      .filter(
        (row) =>
          !unreadable.has(row.nodeId) &&
          nodes.some(
            ({ id, after }) =>
              id === row.nodeId && BigInt(row.revision) > BigInt(after)
          )
      )
      .slice(0, state.pageSize),
  });
  const post = vi.fn((_: string, { json }: { json: NodeCatchUpInput }) => ({
    json: async () => {
      if (!state.isReachable) throw new Error('offline');
      return answer(json);
    },
  }));

  const write = (id: string, by: string, data: Uint8Array) => {
    const row: NodeCatchUpUpdate = {
      id: generateId(IdType.Update),
      nodeId: id,
      rootId: spaceId,
      workspaceId: 'workspace',
      revision: `${rows.length + 1}`,
      hasDocument: true,
      data: encodeState(data),
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, rows.length)).toISOString(),
      createdBy: by,
    };
    rows.push(row);
    return { ...row, mergedUpdates: null } as SyncNodeUpdateData;
  };

  return {
    answer,
    post,
    state,
    unreadable,
    write,
    /** A page as someone saved it, and the update that this makes. */
    save: (id: string, by: string, name: string) => {
      const doc = docs.get(id) ?? new YDoc();
      docs.set(id, doc);
      const attributes: PageAttributes = {
        type: 'page',
        name,
        parentId: spaceId,
      };
      return write(id, by, doc.update(pageAttributesSchema, attributes)!);
    },
    remove: (id: string) => {
      const kept = rows.filter((row) => row.nodeId !== id);
      rows.splice(0, rows.length, ...kept);
    },
  };
};

const setup = async (foreignKeys: boolean) => {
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
  sqlite.exec(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);

  const server = createServer();
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    role: 'owner',
    fetchesNodeStates: false,
    account: { id: 'account', client: { post: server.post } },
    collaborations: { getGroupRoles: () => ({}) },
    mutations: { scheduleSync: vi.fn() },
    nodeCounters: { checkCountersForCreatedNode: async () => {} },
  } as unknown as WorkspaceService;
  const nodes = new NodeService(workspace);
  const documents = new DocumentService(workspace);

  await nodes.syncServerNodeUpdate(
    server.write(
      spaceId,
      'member',
      new YDoc().update(spaceAttributesSchema, {
        type: 'space',
        name: 'Space',
        collaborators: { member: 'admin' },
        visibility: 'private',
      })!
    )
  );

  const content = (id: string, text: string): RichTextContent => ({
    type: 'rich_text',
    blocks: {
      one: {
        id: 'one',
        type: 'paragraph',
        parentId: id,
        index: 'a0',
        content: [{ type: 'text', text }],
      } as Block,
    },
  });

  return {
    database,
    server,
    nodes,
    /** A page that is here and on the server, with a body. */
    page: async () => {
      const id = generateId(IdType.Page);
      await nodes.syncServerNodeUpdate(server.save(id, 'author', 'First'));
      await documents.syncServerDocumentUpdate({
        id: generateId(IdType.Update),
        documentId: id,
        rootId: spaceId,
        workspaceId: 'workspace',
        createdBy: 'author',
        createdAt: '2026-12-01T00:00:00.000Z',
        revision: '1',
        data: encodeState(
          new YDoc().update(richTextContentSchema, content(id, 'Confirmed'))!
        ),
        mergedUpdates: null,
      } as SyncDocumentUpdateData);
      return id;
    },
    edit: async (id: string) => {
      await nodes.updateNode(id, (page) => ({ ...page, name: 'Unsent' }));
      const { state } = await database
        .selectFrom('document_states')
        .select('state')
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      await documents.updateDocument(
        id,
        new YDoc(state).update(richTextContentSchema, content(id, 'Unsent'))!,
        BODY_FORM
      );
    },
    /** What an earlier version did to a deletion that followed an edit. */
    loseQueue: () => database.deleteFrom('mutations').execute(),
    find: async (id: string) => {
      const node = await database
        .selectFrom('nodes')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      return (
        node && {
          name: (JSON.parse(node.attributes) as PageAttributes).name,
          createdBy: node.created_by,
          updatedBy: node.updated_by,
        }
      );
    },
    body: async (id: string) => {
      const document = await database
        .selectFrom('documents')
        .select('content')
        .where('id', '=', id)
        .executeTakeFirst();
      return document && JSON.stringify(JSON.parse(document.content));
    },
    queued: async () =>
      (await database.selectFrom('mutations').select('type').execute()).map(
        ({ type }) => type
      ),
  };
};

let device: Awaited<ReturnType<typeof setup>>;

describe.each([true, false])(
  'a page whose deletion never reached the server (foreign keys: %s)',
  (foreignKeys) => {
    beforeEach(async () => {
      device = await setup(foreignKeys);
    });
    afterEach(async () => {
      await device.database.destroy();
    });

    it('comes back when someone else edits it', async () => {
      const id = await device.page();
      await device.edit(id);
      await device.nodes.deleteNode(id);
      await device.loseQueue();

      await device.nodes.syncServerNodeUpdate(
        device.server.save(id, 'other', 'Second')
      );
      expect(await device.find(id)).toEqual({
        name: 'Second',
        createdBy: 'author',
        updatedBy: 'other',
      });
      expect(await device.body(id)).toContain('Confirmed');
      expect(await device.body(id)).not.toContain('Unsent');

      // The stream carries on, and so does the page.
      await device.nodes.syncServerNodeUpdate(
        device.server.save(id, 'other', 'Third')
      );
      expect(await device.find(id)).toMatchObject({ name: 'Third' });
    });

    it('comes back without waiting for an edit, and can be deleted', async () => {
      const id = await device.page();
      await device.nodes.deleteNode(id);
      await device.loseQueue();

      await device.nodes.restoreMissedDeletions();
      expect(await device.find(id)).toMatchObject({ name: 'First' });

      await device.nodes.deleteNode(id);
      expect(await device.find(id)).toBeUndefined();
      expect(await device.queued()).toEqual(['node.delete']);
    });
  }
);

describe('a page that is not on this device', () => {
  beforeEach(async () => {
    device = await setup(true);
  });
  afterEach(async () => {
    await device.database.destroy();
  });

  it('is put together from everything the server has', async () => {
    const id = generateId(IdType.Page);
    for (const name of ['First', 'Second', 'Third'])
      device.server.save(id, 'author', name);
    device.server.state.pageSize = 1;

    await device.nodes.syncServerNodeUpdate(
      device.server.save(id, 'other', 'Fourth')
    );
    expect(await device.find(id)).toMatchObject({ name: 'Fourth' });
  });

  it('stays deleted while its deletion waits to be sent', async () => {
    const id = await device.page();
    await device.edit(id);
    await device.nodes.deleteNode(id);
    const queued = await device.queued();
    device.server.post.mockClear();

    await device.nodes.syncServerNodeUpdate(
      device.server.save(id, 'other', 'Second')
    );
    await device.nodes.restoreMissedDeletions();
    expect(await device.find(id)).toBeUndefined();
    expect(device.server.post).not.toHaveBeenCalled();
    expect(await device.queued()).toEqual(queued);
  });

  it('stays deleted when that happens while the server answers', async () => {
    const id = await device.page();
    await device.nodes.deleteNode(id);
    const queue = await device.database
      .selectFrom('mutations')
      .selectAll()
      .execute();
    await device.loseQueue();
    device.server.post.mockImplementationOnce((_, input) => {
      const answer = device.server.answer(input.json);
      return {
        json: async () => {
          await device.database.insertInto('mutations').values(queue).execute();
          return answer;
        },
      };
    });

    await device.nodes.restoreMissedDeletions();
    expect(await device.find(id)).toBeUndefined();
    expect(await device.queued()).toEqual(['node.delete']);
  });

  it.each(['unreadable', 'gone'])(
    'stays away when it is %s, and holds nothing up',
    async (reason) => {
      const id = await device.page();
      await device.nodes.deleteNode(id);
      await device.loseQueue();
      const update = device.server.save(id, 'other', 'Second');
      if (reason === 'gone') device.server.remove(id);
      else device.server.unreadable.add(id);

      await device.nodes.syncServerNodeUpdate(update);
      await device.nodes.restoreMissedDeletions();
      expect(await device.find(id)).toBeUndefined();
    }
  );

  it('is asked for again when the server could not be reached', async () => {
    const id = await device.page();
    await device.nodes.deleteNode(id);
    await device.loseQueue();
    const update = device.server.save(id, 'other', 'Second');

    device.server.state.isReachable = false;
    await device.nodes.restoreMissedDeletions();
    await expect(device.nodes.syncServerNodeUpdate(update)).rejects.toThrow();
    expect(await device.find(id)).toBeUndefined();

    device.server.state.isReachable = true;
    await device.nodes.restoreMissedDeletions();
    expect(await device.find(id)).toMatchObject({ name: 'Second' });
  });
});
