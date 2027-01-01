import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { UndoneChangesListQueryHandler } from '@colanode/client/handlers/queries/changes/undone-changes-list';
import { MutationsSyncJobHandler } from '@colanode/client/jobs/mutations-sync';
import {
  mapKeptValue,
  writePlaceValue,
} from '@colanode/client/lib/kept-values';
import type { AppService } from '@colanode/client/services/app-service';
import { DocumentService } from '@colanode/client/services/workspaces/document-service';
import { MutationService } from '@colanode/client/services/workspaces/mutation-service';
import { NodeReactionService } from '@colanode/client/services/workspaces/node-reaction-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type { UndoneChange } from '@colanode/client/types';
import { TITLE_PLACE } from '@colanode/client/types/kept-values';
import {
  BODY_FORM,
  type DatabaseViewAttributes,
  generateId,
  getNodeModel,
  IdType,
  type Mutation,
  MutationStatus,
  type NodeAttributes,
  type RichTextContent,
  richTextContentSchema,
  type SyncNodeTombstoneData,
  type SyncNodeUpdateData,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

/** What the server holds, and how it answers, as its mutation route does. */
const createServer = () => {
  const nodes = new Set<string>();
  // Deleted, and still taking edits in.
  const held = new Set<string>();
  const reactions = new Set<string>();
  const received: Mutation[] = [];
  let refuses: (mutation: Mutation) => MutationStatus | undefined = () =>
    undefined;

  const apply = (mutation: Mutation): MutationStatus => {
    const refusal = refuses(mutation);
    if (refusal) return refusal;
    const isEdit =
      mutation.type === 'node.update' || mutation.type === 'document.update';
    const editedId =
      mutation.type === 'document.update'
        ? mutation.data.documentId
        : mutation.data.nodeId;
    if (isEdit && !nodes.has(editedId) && !held.has(editedId))
      return MutationStatus.NOT_FOUND;
    received.push(mutation);
    if (mutation.type === 'node.create') {
      if (nodes.has(mutation.data.nodeId)) return MutationStatus.OK;
      nodes.add(mutation.data.nodeId);
      return MutationStatus.CREATED;
    }
    if (mutation.type === 'node.delete') {
      nodes.delete(mutation.data.nodeId);
      return MutationStatus.OK;
    }
    const id =
      mutation.type === 'document.update'
        ? mutation.data.documentId
        : mutation.data.nodeId;
    if (!isEdit && !nodes.has(id)) return MutationStatus.NOT_FOUND;
    if (mutation.type === 'node.reaction.create')
      reactions.add(`${id} ${mutation.data.reaction}`);
    if (mutation.type === 'node.reaction.delete')
      reactions.delete(`${id} ${mutation.data.reaction}`);
    return MutationStatus.OK;
  };

  return {
    nodes,
    held,
    reactions,
    received,
    refuse: (next: typeof refuses) => {
      refuses = next;
    },
    sync: (mutations: Mutation[]) => ({
      results: mutations.map((mutation) => ({
        id: mutation.id,
        status: apply(mutation),
      })),
    }),
  };
};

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

  const server = createServer();
  // Stands between the device and the server, for a test to get in the way.
  let connection = async (mutations: Mutation[]) => server.sync(mutations);
  const post = vi.fn(
    (_: string, { json }: { json: { mutations: Mutation[] } }) => ({
      json: async () => {
        // Changes that are sent without end would never let a test finish.
        if (post.mock.calls.length > 60) throw new Error('offline');
        return connection(json.mutations);
      },
    })
  );
  const serverInfo = {
    isAvailable: true,
    takesBodies: true,
    keepsDeleted: false,
  };
  const deleteFile = vi.fn();
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    role: 'owner',
    chatEnabled: true,
    syncOpenDocuments: false,
    fetchesNodeStates: false,
    canReadCachedNode: async () => true,
    account: {
      socket: { wake: () => undefined },
      id: 'account',
      token: 'token',
      server: serverInfo,
      client: { post },
      app: { jobs: { addJob: vi.fn() } },
    },
    collaborations: { getGroupRoles: () => ({}) },
    files: { deleteFile },
    nodeCounters: {
      checkCountersForCreatedNode: async () => {},
      checkCountersForDeletedNode: async () => {},
    },
  } as unknown as WorkspaceService;
  const nodes = new NodeService(workspace);
  const documents = new DocumentService(workspace);
  const reactions = new NodeReactionService(workspace);
  const restart = () =>
    Object.assign(workspace, { mutations: new MutationService(workspace) });
  Object.assign(workspace, { nodes, documents, nodeReactions: reactions });
  restart();

  const job = new MutationsSyncJobHandler({
    getWorkspace: () => workspace,
    getAccount: () => workspace.account,
  } as unknown as AppService);

  const spaceId = generateId(IdType.Space);
  let revision = 0;
  /** Something that was here before the test, on the server and the device. */
  const existing = async (type: IdType, attributes: NodeAttributes) => {
    const id = type === IdType.Space ? spaceId : generateId(type);
    server.nodes.add(id);
    await nodes.syncServerNodeUpdate({
      id: generateId(IdType.Update),
      nodeId: id,
      rootId: spaceId,
      workspaceId: 'workspace',
      createdBy: 'member',
      createdAt: '2026-12-01T00:00:00.000Z',
      revision: `${++revision}`,
      data: encodeState(
        new YDoc().update(
          getNodeModel(attributes.type).attributesSchema,
          attributes
        )!
      ),
      mergedUpdates: null,
    } as SyncNodeUpdateData);
    return id;
  };
  await existing(IdType.Space, {
    type: 'space',
    name: 'Space',
    collaborators: { member: 'admin' },
    visibility: 'private',
  } as NodeAttributes);
  const pageAttributes: NodeAttributes = {
    type: 'page',
    name: 'Before',
    parentId: spaceId,
  };

  return {
    database,
    server,
    serverInfo,
    deleteFile,
    workspace,
    goneOnServer: async (id: string, isHeld = true) => {
      server.nodes.delete(id);
      if (isHeld) server.held.add(id);
      await nodes.syncServerNodeDelete({
        id,
        rootId: spaceId,
        workspaceId: 'workspace',
        deletedAt: new Date().toISOString(),
        deletedBy: 'other',
        revision: `${++revision}`,
      } as SyncNodeTombstoneData);
    },
    nodes,
    reactions,
    post,
    existing,
    restart,
    spaceId,
    connect: (next: typeof connection) => {
      connection = next;
    },
    sync: () => workspace.mutations.sync(),
    runJob: () => job.handleJob({ type: 'mutations.sync', userId: 'member' }),
    find: (id: string) =>
      database
        .selectFrom('nodes')
        .select('attributes')
        .where('id', '=', id)
        .executeTakeFirst(),
    page: () => existing(IdType.Page, pageAttributes),
    message: async () => {
      const channel = await existing(IdType.Channel, {
        type: 'channel',
        name: 'Channel',
        parentId: spaceId,
      });
      return existing(IdType.Message, {
        type: 'message',
        subtype: 'standard',
        parentId: channel,
      });
    },
    newPage: async () => {
      const id = generateId(IdType.Page);
      await nodes.insertNode(id, pageAttributes);
      // Its attributes can only be edited with a state to edit.
      await database
        .insertInto('node_states')
        .values({ id, revision: '0', state: new YDoc().getState() })
        .execute();
      return id;
    },
    rename: async (id: string, name: string) =>
      expect(
        await nodes.updateNode(id, (attributes) => ({ ...attributes, name }))
      ).toBe('success'),
    write: async (id: string, text: string) => {
      const content = {
        type: 'rich_text',
        blocks: {
          one: {
            id: 'one',
            type: 'paragraph',
            parentId: id,
            index: 'a0',
            content: [{ type: 'text', text }],
          },
        },
      } as RichTextContent;
      await documents.updateDocument(
        id,
        new YDoc().update(richTextContentSchema, content)!,
        BODY_FORM
      );
    },
    types: () => server.received.map(({ type }) => type),
    /** The server tells this device what it no longer has. */
    hearOfDeletion: (id: string) =>
      nodes.syncServerNodeDelete({
        id,
        rootId: spaceId,
        workspaceId: 'workspace',
        deletedBy: 'member',
        deletedAt: '2026-12-02T00:00:00.000Z',
        revision: `${++revision}`,
      } as SyncNodeTombstoneData),
    keep: (id: string, mine: string) =>
      database
        .insertInto('kept_values')
        .values({
          node_id: id,
          place: TITLE_PLACE,
          base: null,
          mine: writePlaceValue(mine),
          created_at: '2026-12-01T00:00:00.000Z',
        })
        .execute(),
    keptValues: async () =>
      (await database.selectFrom('kept_values').selectAll().execute()).map(
        mapKeptValue
      ),
    copies: async () =>
      (
        await database.selectFrom('undone_changes').select('data').execute()
      ).map(({ data }) => JSON.parse(data) as UndoneChange),
    queued: async () =>
      (
        await database
          .selectFrom('mutations')
          .select('type')
          .orderBy('id')
          .execute()
      ).map(({ type }) => type),
  };
};

let device: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  device = await setup();
});
afterEach(async () => {
  await device.database.destroy();
});

describe('something the server has, deleted before its edits were sent', () => {
  it('is deleted there after one edit', async () => {
    const id = await device.page();
    await device.rename(id, 'After');
    await device.nodes.deleteNode(id);

    expect(await device.sync()).toBe(true);
    expect(device.server.nodes).not.toContain(id);
    // The edit is of no use to anyone any more.
    expect(device.types()).toEqual(['node.delete']);
    expect(await device.queued()).toEqual([]);
  });

  it('is deleted there after several edits, its body included', async () => {
    const id = await device.page();
    const other = await device.page();
    await device.rename(id, 'One');
    await device.write(id, 'Written');
    await device.rename(other, 'Kept');
    await device.rename(id, 'Two');
    await device.nodes.deleteNode(id);

    expect(await device.sync()).toBe(true);
    expect(device.server.nodes).not.toContain(id);
    expect(device.server.nodes).toContain(other);
    expect(device.types()).toEqual(['node.update', 'node.delete']);
    expect(await device.queued()).toEqual([]);
  });

  it('is deleted there after an edit of its body alone', async () => {
    const id = await device.page();
    await device.write(id, 'Written');
    await device.nodes.deleteNode(id);

    expect(await device.sync()).toBe(true);
    expect(device.server.nodes).not.toContain(id);
    expect(await device.queued()).toEqual([]);
  });

  it('is deleted there when it is a row or a view', async () => {
    const database = await device.existing(IdType.Database, {
      type: 'database',
      name: 'Tasks',
      parentId: device.spaceId,
      fields: {},
    } as NodeAttributes);
    const row = await device.existing(IdType.Record, {
      type: 'record',
      name: 'Row',
      parentId: database,
      databaseId: database,
      fields: {},
    } as NodeAttributes);
    const view = await device.existing(IdType.DatabaseView, {
      type: 'database_view',
      name: 'View',
      parentId: database,
      layout: 'table',
      index: 'a0',
    } as DatabaseViewAttributes);
    for (const id of [row, view]) {
      await device.rename(id, 'After');
      await device.nodes.deleteNode(id);
    }

    expect(await device.sync()).toBe(true);
    expect(device.server.nodes).toContain(database);
    expect(device.server.nodes).not.toContain(row);
    expect(device.server.nodes).not.toContain(view);
  });

  it('is deleted there once the connection is back', async () => {
    const id = await device.page();
    device.serverInfo.isAvailable = false;
    await device.rename(id, 'After');
    expect(await device.sync()).toBe(false);
    await device.nodes.deleteNode(id);
    expect(await device.sync()).toBe(false);
    device.restart();
    expect(await device.sync()).toBe(false);
    expect(device.server.nodes).toContain(id);

    device.serverInfo.isAvailable = true;
    expect(await device.sync()).toBe(true);
    expect(device.server.nodes).not.toContain(id);
    expect(await device.queued()).toEqual([]);
  });

  it('is deleted there without another edit when the request failed', async () => {
    const id = await device.page();
    await device.rename(id, 'After');
    await device.nodes.deleteNode(id);
    device.connect(async () => {
      throw new Error('connection lost');
    });
    // The job runs again by itself, whatever happens on this device.
    expect(await device.runJob()).toMatchObject({ type: 'retry' });

    device.connect(async (mutations) => device.server.sync(mutations));
    expect(await device.runJob()).toEqual({ type: 'success' });
    expect(device.server.nodes).not.toContain(id);
  });

  it.each([true, false])(
    'is deleted there when that happens while an edit is on its way (answered: %s)',
    async (isAnswered) => {
      const id = await device.page();
      await device.rename(id, 'After');
      device.connect(async (mutations) => {
        const answer = device.server.sync(mutations);
        device.connect(async (next) => device.server.sync(next));
        await device.nodes.deleteNode(id);
        if (!isAnswered) throw new Error('connection lost');
        return answer;
      });

      expect(await device.sync()).toBe(isAnswered);
      expect(await device.sync()).toBe(true);
      expect(device.server.nodes).not.toContain(id);
      expect(await device.queued()).toEqual([]);
    }
  );

  it('keeps the edits until the server has taken the deletion', async () => {
    const id = await device.page();
    await device.rename(id, 'After');
    await device.nodes.deleteNode(id);
    device.connect(async () => {
      throw new Error('connection lost');
    });

    expect(await device.sync()).toBe(false);
    expect(await device.queued()).toEqual(['node.update', 'node.delete']);
  });
});

describe('something the server may not have, deleted before it was sent', () => {
  it('leaves nothing there', async () => {
    const id = await device.newPage();
    await device.rename(id, 'After');
    await device.write(id, 'Written');
    await device.nodes.deleteNode(id);

    expect(await device.sync()).toBe(true);
    expect(device.post).not.toHaveBeenCalled();
    expect(device.server.nodes).not.toContain(id);
    expect(await device.queued()).toEqual([]);
  });

  it('leaves nothing there when the app was restarted in between', async () => {
    const id = await device.newPage();
    await device.write(id, 'Written');
    await device.nodes.deleteNode(id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    device.restart();

    expect(await device.sync()).toBe(true);
    expect(device.server.nodes).not.toContain(id);
    expect(await device.queued()).toEqual([]);
  });

  it.each([false, true])(
    'is deleted there when the answer to its creation was lost (restarted: %s)',
    async (isRestarted) => {
      const id = await device.newPage();
      device.connect(async (mutations) => {
        device.server.sync(mutations);
        throw new Error('connection lost');
      });
      expect(await device.sync()).toBe(false);
      expect(device.server.nodes).toContain(id);
      await device.rename(id, 'After');
      await device.nodes.deleteNode(id);
      if (isRestarted) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        device.restart();
      }

      device.connect(async (mutations) => device.server.sync(mutations));
      expect(await device.sync()).toBe(true);
      expect(device.server.nodes).not.toContain(id);
      expect(await device.queued()).toEqual([]);
    }
  );

  it('does not come into being there after its deletion', async () => {
    const id = await device.newPage();
    device.server.refuse(({ type }) =>
      type === 'node.create' ? MutationStatus.INTERNAL_SERVER_ERROR : undefined
    );
    device.connect(async (mutations) => {
      const answer = device.server.sync(mutations);
      device.connect(async (next) => device.server.sync(next));
      await device.nodes.deleteNode(id);
      return answer;
    });
    await device.sync();
    device.server.refuse(() => undefined);
    await device.sync();

    expect(device.server.nodes).not.toContain(id);
    expect(await device.queued()).toEqual([]);
  });
});

describe('a reaction taken back before it was sent', () => {
  it('is gone from the server when it had been there', async () => {
    const id = await device.message();
    await device.reactions.createNodeReaction(id, 'like');
    await device.sync();
    expect(device.server.reactions.size).toBe(1);

    await device.reactions.deleteNodeReaction(id, 'like');
    await device.reactions.createNodeReaction(id, 'like');
    await device.reactions.deleteNodeReaction(id, 'like');
    expect(await device.sync()).toBe(true);
    expect(device.server.reactions.size).toBe(0);
    expect(await device.queued()).toEqual([]);
  });

  it('is gone from the server when the answer to it was lost', async () => {
    const id = await device.message();
    await device.reactions.createNodeReaction(id, 'like');
    device.connect(async (mutations) => {
      device.server.sync(mutations);
      device.connect(async (next) => device.server.sync(next));
      throw new Error('connection lost');
    });
    await device.sync();
    expect(device.server.reactions.size).toBe(1);

    await device.reactions.deleteNodeReaction(id, 'like');
    expect(await device.sync()).toBe(true);
    expect(device.server.reactions.size).toBe(0);
  });

  it('is not sent at all when it never left the device', async () => {
    const id = await device.message();
    for (let count = 0; count < 2; count++) {
      await device.reactions.createNodeReaction(id, 'like');
      await device.reactions.deleteNodeReaction(id, 'like');
    }
    expect(await device.sync()).toBe(true);
    expect(device.post).not.toHaveBeenCalled();
    expect(await device.queued()).toEqual([]);
  });

  it('stays when it was put back', async () => {
    const id = await device.message();
    await device.reactions.createNodeReaction(id, 'like');
    await device.sync();
    await device.reactions.deleteNodeReaction(id, 'like');
    await device.reactions.createNodeReaction(id, 'like');
    expect(await device.sync()).toBe(true);
    expect(device.server.reactions.size).toBe(1);
  });
});

describe('a deletion that is undone', () => {
  beforeEach(() => {
    device.serverInfo.keepsDeleted = true;
  });
  const name = async (id: string) => {
    const node = await device.find(id);
    return node && (JSON.parse(node.attributes) as { name: string }).name;
  };

  it('is never sent, and the edits from before it are', async () => {
    const id = await device.page();
    await device.rename(id, 'After');
    await device.nodes.deleteNode(id);
    expect(await device.find(id)).toBeUndefined();

    expect(await device.nodes.undoDelete(id)).toBe(true);
    expect(await name(id)).toBe('After');
    expect(await device.sync()).toBe(true);
    expect(device.types()).toEqual(['node.update']);
    expect(await device.queued()).toEqual([]);
  });

  it('works without a connection', async () => {
    const id = await device.page();
    device.serverInfo.isAvailable = false;
    await device.nodes.deleteNode(id);
    await device.sync();
    expect(await device.nodes.undoDelete(id)).toBe(true);

    device.serverInfo.isAvailable = true;
    expect(await device.sync()).toBe(true);
    expect(device.server.nodes).toContain(id);
    expect(device.types()).toEqual([]);
  });

  it('is left to the server once it has been sent', async () => {
    const id = await device.page();
    await device.nodes.deleteNode(id);
    await device.sync();
    expect(await device.nodes.undoDelete(id)).toBe(false);
    expect(await device.find(id)).toBeUndefined();
  });

  it('is still sent when it could not be undone', async () => {
    const id = await device.page();
    await device.nodes.deleteNode(id);
    const reading = vi
      .spyOn(device.nodes, 'readNodeState')
      .mockRejectedValueOnce(new Error('busy'));
    await expect(device.nodes.undoDelete(id)).rejects.toThrow('busy');
    reading.mockRestore();
    expect(await device.sync()).toBe(true);
    expect(device.server.nodes).not.toContain(id);
    expect(await device.queued()).toEqual([]);
  });

  it('is left to the server if someone else deleted it too', async () => {
    const id = await device.page();
    await device.nodes.deleteNode(id);
    await device.database
      .deleteFrom('tombstones')
      .where('id', '=', id)
      .execute();
    expect(await device.nodes.undoDelete(id)).toBe(false);
    expect(await device.queued()).toEqual([]);
  });

  it('leaves nothing out that was written before it', async () => {
    const id = await device.page();
    device.serverInfo.isAvailable = false;
    await device.rename(id, 'After');
    await device.write(id, 'Written');
    await device.nodes.deleteNode(id);
    device.serverInfo.isAvailable = true;

    expect(await device.sync()).toBe(true);
    // In this order, so that the server has all of it when it is deleted.
    expect(device.types()).toEqual([
      'node.update',
      'document.update',
      'node.delete',
    ]);
    expect(await device.queued()).toEqual([]);
    expect(await device.nodes.undoDelete(id)).toBe(false);
  });

  it('is sent when an edit from before it is refused', async () => {
    const id = await device.page();
    await device.rename(id, 'After');
    await device.nodes.deleteNode(id);
    device.server.refuse((mutation) =>
      mutation.type === 'node.update' ? MutationStatus.FORBIDDEN : undefined
    );
    await device.sync();
    expect(device.server.nodes).not.toContain(id);
    expect(await device.find(id)).toBeUndefined();
    expect(await device.queued()).toEqual([]);
  });

  it('waits for the answer to one that is on its way', async () => {
    const id = await device.page();
    await device.nodes.deleteNode(id);
    let answer = () => {};
    const isSent = new Promise<void>((sent) => {
      device.connect(async (mutations) => {
        sent();
        await new Promise<void>((resolve) => (answer = resolve));
        return device.server.sync(mutations);
      });
    });
    const syncing = device.sync();
    await isSent;
    const undone = device.nodes.undoDelete(id);
    answer();
    await syncing;
    expect(await undone).toBe(false);
    expect(device.server.nodes).not.toContain(id);
  });

  it('is not sent by a sync that had read it already', async () => {
    const id = await device.page();
    const other = await device.page();
    // The first batch is under way while what comes after it is undone.
    for (let i = 0; i < 200; i++) await device.rename(other, `Name ${i}`);
    await device.nodes.deleteNode(id);
    let undone: Promise<boolean> | undefined;
    device.connect(async (mutations) => {
      undone ??= device.nodes.undoDelete(id);
      await undone;
      return device.server.sync(mutations);
    });
    expect(await device.sync()).toBe(true);
    expect(await undone).toBe(true);
    expect(device.types()).not.toContain('node.delete');
    expect(device.server.nodes).toContain(id);
    expect(await device.find(id)).toBeDefined();
  });

  it('brings back what the server never had, and sends it', async () => {
    const id = await device.newPage();
    await device.write(id, 'Written');
    await device.nodes.deleteNode(id);
    expect(await device.nodes.undoDelete(id)).toBe(true);
    expect(await device.sync()).toBe(true);
    expect(device.types()).toEqual(['node.create', 'document.update']);
    expect(device.server.nodes).toContain(id);
  });

  it('sends what the server never had, with what was made in it', async () => {
    const id = await device.newPage();
    await device.write(id, 'Written');
    const child = generateId(IdType.Page);
    await device.nodes.insertNode(child, {
      type: 'page',
      name: 'In it',
      parentId: id,
    });
    await device.nodes.deleteNode(id);
    expect(await device.sync()).toBe(true);
    expect(device.types()).toEqual([
      'node.create',
      'document.update',
      'node.create',
      'node.delete',
    ]);
    expect(await device.find(child)).toBeDefined();
    expect(await device.queued()).toEqual([]);
  });

  it('works while the server is not known to be out of reach', async () => {
    const id = await device.page();
    await device.write(id, 'Written');
    await device.nodes.deleteNode(id);
    device.connect(async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(await device.sync()).toBe(false);
    expect(device.post).toHaveBeenCalled();

    expect(await device.nodes.undoDelete(id)).toBe(true);
    device.connect(async (mutations) => device.server.sync(mutations));
    expect(await device.sync()).toBe(true);
    expect(device.types()).toEqual(['document.update']);
    expect(device.server.nodes).toContain(id);
    expect(await device.copies()).toEqual([]);
  }, 20_000);

  it('works after an error of the server', async () => {
    const id = await device.page();
    await device.nodes.deleteNode(id);
    device.server.refuse(() => MutationStatus.INTERNAL_SERVER_ERROR);
    expect(await device.sync()).toBe(false);
    expect(await device.nodes.undoDelete(id)).toBe(true);
    device.server.refuse(() => undefined);
    expect(await device.sync()).toBe(true);
    expect(device.server.nodes).toContain(id);
  }, 20_000);

  it('says so when the server had taken it, and its answer was lost', async () => {
    const id = await device.page();
    await device.write(id, 'Written');
    await device.nodes.deleteNode(id);
    device.connect(async (mutations) => {
      device.server.sync(mutations);
      throw new TypeError('Failed to fetch');
    });
    await device.sync();
    expect(device.types()).toEqual(['document.update', 'node.delete']);
    expect(await device.nodes.undoDelete(id)).toBe(true);

    await device.hearOfDeletion(id);
    expect(await device.find(id)).toBeUndefined();
    expect(await device.copies()).toContainEqual({
      type: 'node.undelete',
      node: expect.objectContaining({ id }),
    });
  }, 20_000);

  it('has the edits from before it on the server, for the restore', async () => {
    const id = await device.page();
    await device.rename(id, 'After');
    await device.write(id, 'Written');
    await device.nodes.deleteNode(id);
    expect(await device.sync()).toBe(true);
    expect(device.types()).toEqual([
      'node.update',
      'document.update',
      'node.delete',
    ]);
    expect(await device.nodes.undoDelete(id)).toBe(false);
  });

  it('puts aside an edit that could not be sent before it', async () => {
    const id = await device.page();
    await device.database.deleteFrom('node_states').execute();
    await device.rename(id, 'After');
    expect(await device.queued()).toEqual(['node.edit']);
    await device.nodes.deleteNode(id);
    expect(await device.sync()).toBe(true);
    expect(await device.queued()).toEqual([]);
    expect(await device.copies()).toEqual([
      {
        type: 'node.gone',
        node: expect.objectContaining({ id, name: 'After' }),
        content: null,
      },
    ]);
  });

  it('leaves a value that is still to be chosen', async () => {
    const id = await device.page();
    await device.keep(id, 'Mine');
    await device.nodes.deleteNode(id);
    expect(await device.nodes.undoDelete(id)).toBe(true);
    expect(await device.keptValues()).toHaveLength(1);

    await device.nodes.deleteNode(id);
    await device.sync();
    await device.hearOfDeletion(id);
    expect(await device.nodes.undoDelete(id)).toBe(false);
    expect(await device.keptValues()).toEqual([
      expect.objectContaining({ nodeId: id, mine: 'Mine' }),
    ]);
    expect(await device.copies()).toEqual([]);
  });

  it('leaves a value to choose nowhere that it cannot come back', async () => {
    device.serverInfo.keepsDeleted = false;
    const id = await device.page();
    await device.keep(id, 'Mine');
    await device.nodes.deleteNode(id);
    await device.sync();
    await device.hearOfDeletion(id);
    expect(await device.keptValues()).toEqual([]);
  });

  it.each(['the file', 'the page it is in'])(
    'keeps what is needed to go on sending a file, with %s deleted',
    async (what) => {
      const page = await device.page();
      const id = await device.existing(IdType.File, {
        type: 'file',
        name: 'photo.png',
        parentId: page,
        subtype: 'image',
        originalName: 'photo.png',
        mimeType: 'image/png',
        extension: '.png',
        size: 1,
        version: 'v',
        status: 0,
      } as unknown as NodeAttributes);
      const now = new Date().toISOString();
      await device.database
        .insertInto('local_files')
        .values({
          id,
          version: 'v',
          path: 'photo.png',
          created_at: now,
          opened_at: now,
          download_status: 2,
          download_progress: 100,
          download_retries: 0,
        } as never)
        .execute();
      await device.database
        .insertInto('uploads')
        .values({
          file_id: id,
          status: 1,
          retries: 0,
          created_at: now,
          progress: 40,
        })
        .execute();
      await device.nodes.deleteNode(what === 'the file' ? id : page);
      await device.sync();
      await device.hearOfDeletion(id);
      expect(await device.find(id)).toBeUndefined();
      const left = async (table: 'uploads' | 'local_files') =>
        (await device.database.selectFrom(table).selectAll().execute()).length;
      expect(await left('uploads')).toBe(1);
      expect(await left('local_files')).toBe(1);
      expect(device.deleteFile).not.toHaveBeenCalled();
    }
  );
});

describe('a page that somebody else deleted before its edits were sent', () => {
  beforeEach(() => {
    device.serverInfo.keepsDeleted = true;
  });
  const listed = () =>
    new UndoneChangesListQueryHandler({
      getWorkspace: () => device.workspace,
    } as unknown as AppService).handleQuery({
      type: 'undone.changes.list',
      userId: 'member',
    });
  const kept = async () =>
    (await device.database.selectFrom('undone_changes').select('id').execute())
      .length;

  it('is gone here, and the server still gets them', async () => {
    const id = await device.page();
    await device.rename(id, 'After');
    await device.write(id, 'Written');
    await device.goneOnServer(id);

    expect(await device.find(id)).toBeUndefined();
    // They are in one place or the other, whatever happens now.
    expect(await kept()).toBe(1);
    expect(await listed()).toEqual([]);

    expect(await device.sync()).toBe(true);
    expect(device.types()).toEqual(['node.update', 'document.update']);
    expect(await device.queued()).toEqual([]);
    expect(await kept()).toBe(0);
  });

  it('sends a new page in it as well', async () => {
    const id = await device.newPage();
    await device.write(id, 'Written');
    await device.sync();
    expect(device.types()).toEqual(['node.create', 'document.update']);
    await device.write(id, 'Written on');
    await device.goneOnServer(id);
    await device.sync();
    expect(await device.queued()).toEqual([]);
    expect(await kept()).toBe(0);
  });

  it('shows what was written if the server does not take it', async () => {
    const id = await device.page();
    await device.write(id, 'Written');
    await device.goneOnServer(id, false);
    expect(await listed()).toEqual([]);
    for (let round = 0; round < 12; round++) await device.sync();

    expect(await device.queued()).toEqual([]);
    const [entry] = await listed();
    expect(entry?.change).toMatchObject({
      type: 'node.gone',
      node: { id },
      content: { blocks: { one: { content: [{ text: 'Written' }] } } },
    });
    expect(await listed()).toHaveLength(1);
    // The server is told nothing of it, and nothing is made anew.
    expect(device.types()).toEqual([]);
  });

  it('keeps the edits for later without a connection', async () => {
    const id = await device.page();
    await device.write(id, 'Written');
    await device.goneOnServer(id);
    device.serverInfo.isAvailable = false;
    await device.sync();
    device.restart();
    expect(await kept()).toBe(1);
    expect(await listed()).toEqual([]);
    device.serverInfo.isAvailable = true;
    await device.sync();
    expect(device.types()).toEqual(['document.update']);
    expect(await kept()).toBe(0);
  });

  it('leaves nothing behind when nothing was written', async () => {
    const id = await device.page();
    await device.goneOnServer(id);
    await device.sync();
    expect(await kept()).toBe(0);
    expect(device.post).not.toHaveBeenCalled();
  });

  it('shows them at once where nothing is kept', async () => {
    device.serverInfo.keepsDeleted = false;
    const id = await device.page();
    await device.write(id, 'Written');
    await device.goneOnServer(id, false);
    expect(await listed()).toHaveLength(1);
    expect(await device.queued()).toEqual([]);
  });
});
