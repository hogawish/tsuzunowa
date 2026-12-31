import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { DocumentService } from '@colanode/client/services/workspaces/document-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  BODY_FORM,
  type Block,
  generateId,
  IdType,
  pageAttributesSchema,
  type RichTextContent,
  richTextContentSchema,
  spaceAttributesSchema,
  type SyncDocumentUpdateData,
  type SyncNodeTombstoneData,
  type SyncNodeUpdateData,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const oldSpace = generateId(IdType.Space);
const newSpace = generateId(IdType.Space);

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

/** A device that has read the first Space, with one page and its body. */
const setup = async () => {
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
  sqlite.exec('PRAGMA foreign_keys = OFF');

  const moveOpenDocument = vi.fn(async () => {});
  const archives = { noteDeleted: vi.fn() };
  type Asked = { id: string; after: string }[];
  /** What the server answers when it is asked for updates of nodes. */
  const catchUp = vi.fn(
    async (_nodes: Asked): Promise<{ nodeId: string }[]> => []
  );
  const post = (_url: string, { json }: { json: { nodes: Asked } }) => ({
    json: async () => ({ updates: await catchUp(json.nodes) }),
  });
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    role: 'owner',
    fetchesNodeStates: false,
    account: {
      id: 'account',
      client: { post },
      server: { keepsDeleted: false },
    },
    archives,
    collaborations: { getGroupRoles: () => ({}) },
    mutations: { scheduleSync: vi.fn() },
    synchronizer: { moveOpenDocument },
    nodeCounters: {
      checkCountersForCreatedNode: async () => {},
      checkCountersForDeletedNode: async () => {},
    },
  } as unknown as WorkspaceService;
  const nodes = new NodeService(workspace);
  const documents = new DocumentService(workspace);

  let revision = 0;
  const update = (nodeId: string, rootId: string, data: Uint8Array) =>
    ({
      id: generateId(IdType.Update),
      nodeId,
      rootId,
      workspaceId: 'workspace',
      revision: `${++revision}`,
      hasDocument: true,
      data: encodeState(data),
      createdAt: '2026-12-01T00:00:00.000Z',
      createdBy: 'member',
      mergedUpdates: null,
    }) as SyncNodeUpdateData;
  for (const id of [oldSpace, newSpace])
    await nodes.syncServerNodeUpdate(
      update(
        id,
        id,
        new YDoc().update(spaceAttributesSchema, {
          type: 'space',
          name: 'Space',
          collaborators: { member: 'admin' },
          visibility: 'private',
        })!
      )
    );

  const page = generateId(IdType.Page);
  const ydoc = new YDoc();
  const write = (rootId: string, name: string, parentId = rootId) =>
    update(
      page,
      rootId,
      ydoc.update(pageAttributesSchema, { type: 'page', name, parentId })!
    );
  await nodes.syncServerNodeUpdate(write(oldSpace, 'Page'));
  await documents.syncServerDocumentUpdate({
    id: generateId(IdType.Update),
    documentId: page,
    rootId: oldSpace,
    workspaceId: 'workspace',
    createdBy: 'member',
    createdAt: '2026-12-01T00:00:00.000Z',
    revision: '1',
    data: encodeState(
      new YDoc().update(richTextContentSchema, content(page, 'Confirmed'))!
    ),
    mergedUpdates: null,
  } as SyncDocumentUpdateData);

  const row = () =>
    database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', page)
      .executeTakeFirst();
  const body = async () =>
    (
      await database
        .selectFrom('documents')
        .select('content')
        .where('id', '=', page)
        .executeTakeFirst()
    )?.content;

  return {
    database,
    nodes,
    page,
    write,
    row,
    body,
    moveOpenDocument,
    archives,
    catchUp,
    lastRevision: () => `${revision}`,
    editBody: async () => {
      const { state } = await database
        .selectFrom('document_states')
        .select('state')
        .where('id', '=', page)
        .executeTakeFirstOrThrow();
      await documents.updateDocument(
        page,
        new YDoc(state).update(richTextContentSchema, content(page, 'Unsent'))!,
        BODY_FORM
      );
    },
    /** What the server sends about the page in the Space it has left. */
    leave: (
      nodeRevision: string,
      movedToRootId?: string,
      rootId = oldSpace
    ): SyncNodeTombstoneData => ({
      id: page,
      rootId,
      workspaceId: 'workspace',
      deletedBy: 'someone',
      deletedAt: '2026-12-02T00:00:00.000Z',
      revision: '9',
      nodeRevision,
      movedToRootId,
    }),
    undone: async () =>
      (
        await database.selectFrom('undone_changes').select('data').execute()
      ).map(({ data }) => JSON.parse(data)),
    queued: async () =>
      (await database.selectFrom('mutations').select('type').execute()).map(
        ({ type }) => type
      ),
  };
};

let device: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  device = await setup();
});

describe('a person who can read the next Space too', () => {
  it('keeps the page, its body and what was not sent yet', async () => {
    await device.nodes.updateNode(device.page, (page) => ({
      ...page,
      name: 'Unsent',
    }));
    await device.editBody();
    await device.nodes.syncServerNodeDelete(
      device.leave(device.lastRevision(), newSpace)
    );

    expect(await device.row()).toMatchObject({ root_id: newSpace });
    expect(JSON.parse((await device.row())!.attributes).name).toBe('Unsent');
    expect(await device.body()).toContain('Unsent');
    expect(await device.queued()).toEqual(['node.update', 'document.update']);
    expect(await device.undone()).toEqual([]);
    expect(device.moveOpenDocument).toHaveBeenCalledExactlyOnceWith(
      device.page
    );
  });

  it('ends the same when the next Space is heard from first', async () => {
    const last = device.lastRevision();
    await device.nodes.syncServerNodeUpdate(device.write(newSpace, 'Moved'));
    expect(await device.row()).toMatchObject({ root_id: newSpace });
    expect(device.moveOpenDocument).toHaveBeenCalledOnce();

    // Also when access to the next Space was taken away and given back.
    await device.nodes.syncServerNodeDelete(device.leave(last, newSpace));
    await device.nodes.syncServerNodeDelete(device.leave(last));
    expect(await device.row()).toMatchObject({ root_id: newSpace });
    expect(await device.body()).toContain('Confirmed');
  });

  it('is not taken back by an update that was still on its way', async () => {
    const late = device.write(oldSpace, 'Before the move');
    await device.nodes.syncServerNodeDelete(
      device.leave(late.revision, newSpace)
    );
    await device.nodes.syncServerNodeUpdate(late);
    expect(await device.row()).toMatchObject({ root_id: newSpace });
  });

  it('puts a refused deletion back in the next Space', async () => {
    await device.nodes.deleteNode(device.page);
    const mutation = await device.database
      .selectFrom('mutations')
      .select('data')
      .where('type', '=', 'node.delete')
      .executeTakeFirstOrThrow();
    await device.nodes.syncServerNodeDelete(
      device.leave(device.lastRevision(), newSpace)
    );
    await device.nodes.revertNodeDelete(JSON.parse(mutation.data));
    expect(await device.row()).toMatchObject({ root_id: newSpace });
  });
});

describe('a page made in one that had moved without this device knowing', () => {
  const create = async () => {
    const id = generateId(IdType.Page);
    await device.nodes.insertNode(id, {
      type: 'page',
      name: 'Made here',
      parentId: device.page,
    });
    return id;
  };
  const find = (id: string) =>
    device.database
      .selectFrom('nodes')
      .select('root_id')
      .where('id', '=', id)
      .executeTakeFirst();
  const apply = async (items: SyncNodeTombstoneData[], isBatch: boolean) => {
    if (isBatch)
      expect(
        await device.nodes.trySyncServerNodeDeleteBatch(items, () => true)
      ).toBe(items.length);
    else
      for (const item of items) await device.nodes.syncServerNodeDelete(item);
  };

  it.each([false, true])(
    'goes away when it is deleted there, and what was not sent is kept (batch: %s)',
    async (isBatch) => {
      const ids = [await create(), await create()];
      expect(await find(ids[0]!)).toEqual({ root_id: oldSpace });
      // The creation of the second one has been answered.
      await device.database
        .deleteFrom('mutations')
        .where('data', 'like', `%${ids[1]}%`)
        .execute();

      await apply(
        ids.map((id) => ({ ...device.leave('1', undefined, newSpace), id })),
        isBatch
      );
      for (const id of ids) expect(await find(id)).toBeUndefined();
      expect(await device.queued()).toEqual([]);
      const undone = await device.undone();
      expect(undone.map(({ type, node }) => [type, node.id])).toEqual([
        ['node.gone', ids[0]],
      ]);
      expect(await device.row()).toBeDefined();
    }
  );

  it.each([false, true])(
    'stays when it only moved on (batch: %s)',
    async (isBatch) => {
      const ids = [await create(), await create()];
      const thirdSpace = generateId(IdType.Space);
      await apply(
        ids.map((id) => ({ ...device.leave('1', thirdSpace, newSpace), id })),
        isBatch
      );
      for (const id of ids) expect(await find(id)).toBeDefined();
      expect(await device.queued()).toEqual(['node.create', 'node.create']);
      expect(await device.undone()).toEqual([]);
    }
  );

  it('stays when it has arrived from the next Space', async () => {
    const id = await create();
    const state = new YDoc().update(pageAttributesSchema, {
      type: 'page',
      name: 'Arrived',
      parentId: device.page,
    })!;
    // The answer to asking the server for it.
    await device.database
      .insertInto('node_states')
      .values({ id, state, revision: '1' })
      .execute();
    await device.nodes.syncServerNodeUpdate({
      ...device.write(newSpace, 'Arrived', device.page),
      nodeId: id,
      data: encodeState(state),
    });
    expect(await find(id)).toEqual({ root_id: newSpace });
    await device.nodes.syncServerNodeDelete({ ...device.leave('1'), id });
    expect(await find(id)).toEqual({ root_id: newSpace });
  });
});

describe('many at once', () => {
  const tombstones = (movedToRootId?: string) => [
    device.leave(device.lastRevision(), movedToRootId),
    ...['one', 'two'].map((id) => ({
      ...device.leave('1', movedToRootId),
      id,
    })),
  ];
  const apply = (items: SyncNodeTombstoneData[], canContinue = true) =>
    device.nodes.trySyncServerNodeDeleteBatch(items, () => canContinue);

  it('does the same as one at a time', async () => {
    await device.editBody();
    expect(await apply(tombstones(newSpace))).toBe(3);
    expect(await device.row()).toMatchObject({ root_id: newSpace });
    // The Space it left is not the one it is in now.
    expect(await apply(tombstones())).toBe(3);
    expect(await device.row()).toMatchObject({ root_id: newSpace });
    expect(await device.undone()).toEqual([]);

    const gone = tombstones().map((item) => ({ ...item, rootId: newSpace }));
    expect(await apply(gone, false)).toBe(0);
    expect(await device.row()).toBeDefined();
    expect(await apply(gone)).toBe(3);
    expect(await device.row()).toBeUndefined();
    expect(await device.body()).toBeUndefined();
    expect(JSON.stringify(await device.undone())).toContain('Unsent');
  });

  it('stops where a different kind begins', async () => {
    const [first, second, third] = tombstones(newSpace);
    const mixed = [first!, second!, { ...third!, movedToRootId: undefined }];
    expect(await apply(mixed)).toBe(2);
  });
});

describe('a person who cannot read the next Space', () => {
  it('loses the page and its body, with no copy left when all was sent', async () => {
    await device.nodes.syncServerNodeDelete(
      device.leave(device.lastRevision())
    );
    for (const [table, id] of [
      ['nodes', 'id'],
      ['node_states', 'id'],
      ['documents', 'id'],
      ['document_states', 'id'],
      ['document_updates', 'document_id'],
      ['node_interactions', 'node_id'],
    ] as const) {
      const rows = await device.database
        .selectFrom(table)
        .select(id as never)
        .where(id as never, '=', device.page as never)
        .execute();
      expect(rows, table).toEqual([]);
    }
    expect(await device.undone()).toEqual([]);
  });

  it('can still copy what was written here and never sent', async () => {
    await device.editBody();
    await device.nodes.syncServerNodeDelete(
      device.leave(device.lastRevision())
    );
    expect(await device.row()).toBeUndefined();
    expect(await device.queued()).toEqual([]);
    const [change] = await device.undone();
    expect(change.type).toBe('node.gone');
    expect(JSON.stringify(change.content)).toContain('Unsent');
  });

  it('does not get it back from a late update, but does when it returns', async () => {
    const late = device.write(oldSpace, 'Before the move');
    await device.nodes.syncServerNodeDelete(device.leave(late.revision));
    await device.nodes.syncServerNodeUpdate(late);
    expect(await device.row()).toBeUndefined();

    const returned = device.write(oldSpace, 'Back');
    returned.data = encodeState(
      new YDoc().update(pageAttributesSchema, {
        type: 'page',
        name: 'Back',
        parentId: oldSpace,
      })!
    );
    await device.nodes.syncServerNodeUpdate(returned);
    expect(await device.row()).toMatchObject({ root_id: oldSpace });
  });
});

describe('a deletion older than what is held here', () => {
  const apply = async (isBatch: boolean) => {
    const item = device.leave('1');
    if (!isBatch) return device.nodes.syncServerNodeDelete(item);
    const other = { ...item, id: generateId(IdType.Page) };
    expect(
      await device.nodes.trySyncServerNodeDeleteBatch([other, item], () => true)
    ).toBe(2);
  };
  const restore = () =>
    device.nodes.syncServerNodeUpdate(device.write(oldSpace, 'Restored'));
  beforeEach(restore);

  it.each([false, true])(
    'leaves a page that is there again, with what was not sent (batch: %s)',
    async (isBatch) => {
      await device.editBody();
      device.catchUp.mockImplementation(async ([node]) => [
        { nodeId: node!.id },
      ]);
      await apply(isBatch);

      expect(device.catchUp.mock.calls).toEqual([
        [[{ id: device.page, after: '1' }]],
      ]);
      expect(JSON.parse((await device.row())!.attributes).name).toBe(
        'Restored'
      );
      expect(await device.body()).toContain('Unsent');
      expect(await device.queued()).toEqual(['document.update']);
      expect(await device.undone()).toEqual([]);
      expect(device.archives.noteDeleted).not.toHaveBeenCalledWith(device.page);
    }
  );

  it.each([false, true])(
    'takes away a page the server no longer has (batch: %s)',
    async (isBatch) => {
      await apply(isBatch);
      expect(device.catchUp).toHaveBeenCalledOnce();
      expect(await device.row()).toBeUndefined();
      expect(await device.body()).toBeUndefined();
      expect(device.archives.noteDeleted).toHaveBeenCalledWith(device.page);
    }
  );

  it('waits for the server when it cannot be asked', async () => {
    device.catchUp.mockRejectedValueOnce(new Error('offline'));
    await expect(apply(false)).rejects.toThrow('offline');
    expect(await device.row()).toBeDefined();
    await apply(false);
    expect(await device.row()).toBeUndefined();
  });

  it('asks again when the page changes while the server answers', async () => {
    device.catchUp
      .mockImplementationOnce(async () => {
        await device.nodes.syncServerNodeUpdate(
          device.write(oldSpace, 'Changed')
        );
        return [];
      })
      .mockImplementationOnce(async ([node]) => [{ nodeId: node!.id }]);
    await apply(false);
    expect(device.catchUp).toHaveBeenCalledTimes(2);
    expect(await device.row()).toBeDefined();
  });

  it('asks until every page has an answer', async () => {
    const other = generateId(IdType.Page);
    await device.nodes.syncServerNodeUpdate({
      ...device.write(oldSpace, 'Page'),
      nodeId: other,
      data: encodeState(
        new YDoc().update(pageAttributesSchema, {
          type: 'page',
          name: 'Other',
          parentId: oldSpace,
        })!
      ),
    });
    // The first answer has room for one of the two.
    device.catchUp.mockImplementation(async (nodes) => [
      { nodeId: nodes[0]!.id },
    ]);
    await device.nodes.trySyncServerNodeDeleteBatch(
      [device.leave('1'), { ...device.leave('1'), id: other }],
      () => true
    );
    expect(
      device.catchUp.mock.calls.map(([nodes]) => nodes.map(({ id }) => id))
    ).toEqual([[device.page, other], [other]]);
    expect(await device.row()).toBeDefined();
  });

  it('does not ask when access to the Space was taken away', async () => {
    const { nodeRevision: _, ...revoked } = device.leave('1');
    await device.nodes.syncServerNodeDelete(revoked);
    expect(device.catchUp).not.toHaveBeenCalled();
    expect(await device.row()).toBeUndefined();
  });
});
