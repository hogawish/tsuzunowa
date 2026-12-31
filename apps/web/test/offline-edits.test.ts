import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { MutationService } from '@colanode/client/services/workspaces/mutation-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  type FieldValue,
  generateId,
  getNodeModel,
  IdType,
  type Mutation,
  MutationStatus,
  type NodeAttributes,
  type RecordAttributes,
  type SyncNodeTombstoneData,
  type SyncNodeUpdateData,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const rootId = generateId(IdType.Space);
const databaseId = generateId(IdType.Database);
const at = '2026-12-01T00:00:00.000Z';
const text = (value: string): FieldValue => ({ type: 'string', value });

/** Holds the nodes as the server does, and answers as its routes do. */
const createServer = () => {
  const docs = new Map<string, YDoc>();
  const received: Mutation[] = [];
  const updates = new Set<string>();
  let revision = 0;
  const server = {
    docs,
    received,
    updates,
    stateRequests: [] as string[][],
    isOnline: true,
    givesStates: true,
    loses: false,
    answer: (_: Mutation): MutationStatus => MutationStatus.OK,
    read: (id: string) => docs.get(id)!.getObject<RecordAttributes>(),
    /** Somebody else's change, as the stream brings it. */
    change: (id: string, change: (now: RecordAttributes) => NodeAttributes) => {
      const doc = docs.get(id)!;
      const next = change(structuredClone(server.read(id)));
      const data = doc.update(getNodeModel(next.type).attributesSchema, next)!;
      return {
        id: generateId(IdType.Update),
        nodeId: id,
        rootId,
        workspaceId: 'workspace',
        createdBy: 'other',
        createdAt: at,
        revision: `${++revision}`,
        data: encodeState(data),
        mergedUpdates: null,
      } as SyncNodeUpdateData;
    },
    post: (url: string, json: { ids?: string[]; mutations?: Mutation[] }) => {
      if (!server.isOnline) throw new Error('offline');
      if (url.endsWith('/node-states')) {
        if (!server.givesStates) throw new Error('not now');
        server.stateRequests.push(json.ids!);
        return {
          states: json.ids!.flatMap((id) => {
            const doc = docs.get(id);
            const state = doc?.getEncodedState();
            return state ? [{ id, revision: `${revision}`, state }] : [];
          }),
        };
      }
      const results = json.mutations!.map((mutation) => {
        const status = server.answer(mutation);
        if (status === MutationStatus.OK) {
          received.push(mutation);
          if (mutation.type === 'node.update') {
            updates.add(mutation.data.updateId);
            docs.get(mutation.data.nodeId)!.applyUpdate(mutation.data.data);
          } else if (mutation.type === 'node.delete')
            docs.delete(mutation.data.nodeId);
        }
        return { id: mutation.id, status };
      });
      if (server.loses) throw new Error('the answer was lost');
      return { results };
    },
  };
  return server;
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
  const serverInfo = { isAvailable: true, keepsDeleted: false };
  /** The app as it starts, on what the device holds. */
  const start = () => {
    const workspace = {
      database,
      workspaceId: 'workspace',
      userId: 'member',
      accountId: 'account',
      role: 'owner',
      fetchesNodeStates: true,
      account: {
        token: 'token',
        server: serverInfo,
        socket: { wake: () => undefined },
        client: {
          post: (url: string, { json }: { json: object }) => ({
            json: async () => server.post(url, json),
          }),
        },
        app: { jobs: { addJob: vi.fn() } },
      },
      collaborations: { getGroupRoles: () => ({}) },
      synchronizer: { moveOpenDocument: async () => {} },
      nodeCounters: {
        checkCountersForCreatedNode: async () => {},
        checkCountersForDeletedNode: async () => {},
      },
    } as unknown as WorkspaceService;
    const nodes = new NodeService(workspace);
    const mutations = new MutationService(workspace);
    Object.assign(workspace, { nodes, mutations });
    return { nodes, mutations };
  };
  let app = start();

  const arrive = async (id: string, attributes: NodeAttributes) => {
    server.docs.set(id, new YDoc());
    await app.nodes.syncServerNodeUpdate(server.change(id, () => attributes));
  };
  await arrive(rootId, {
    type: 'space',
    name: 'Space',
    collaborators: { member: 'admin' },
    visibility: 'private',
  } as NodeAttributes);
  await arrive(databaseId, {
    type: 'database',
    name: 'Table',
    parentId: rootId,
    fields: {},
  } as NodeAttributes);

  return {
    database,
    server,
    serverInfo,
    get nodes() {
      return app.nodes;
    },
    restart: () => {
      app = start();
    },
    sync: () => app.mutations.sync(),
    row: async (fields: Record<string, FieldValue> = {}, name = 'Row') => {
      const id = generateId(IdType.Record);
      await arrive(id, {
        type: 'record',
        parentId: databaseId,
        databaseId,
        name,
        fields,
      } as NodeAttributes);
      return id;
    },
    write: (id: string, key: string, value: FieldValue) =>
      app.nodes.updateNode<RecordAttributes>(id, (now) => ({
        ...now,
        fields: { ...now.fields, [key]: value },
      })),
    read: async (id: string) => {
      const row = await database
        .selectFrom('nodes')
        .select('attributes')
        .where('id', '=', id)
        .executeTakeFirst();
      return row && (JSON.parse(row.attributes) as RecordAttributes);
    },
    queue: () => database.selectFrom('mutations').selectAll().execute(),
    undone: async () =>
      (
        await database.selectFrom('undone_changes').select('data').execute()
      ).map(({ data }) => JSON.parse(data)),
  };
};

let device: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  device = await setup();
});
afterEach(() => device.database.destroy());

const writeField =
  (key: string, value: FieldValue) => (now: RecordAttributes) => ({
    ...now,
    fields: { ...now.fields, [key]: value },
  });

describe('an edit of a row whose state is not on this device', () => {
  it('is saved without a connection, also over a restart, and sent later', async () => {
    const { server } = device;
    const id = await device.row({ a: text('a'), b: text('b') });
    server.isOnline = false;

    expect(await device.write(id, 'b', text('mine'))).toBe('success');
    expect((await device.read(id))!.fields.b).toEqual(text('mine'));
    expect(await device.sync()).toBe(false);

    device.restart();
    expect(await device.write(id, 'c', text('also mine'))).toBe('success');
    expect(await device.queue()).toMatchObject([{ type: 'node.edit' }]);

    // Somebody else changed another cell meanwhile.
    const others = server.change(id, writeField('a', text('theirs')));
    server.isOnline = true;
    expect(await device.sync()).toBe(true);

    const expected = {
      a: text('theirs'),
      b: text('mine'),
      c: text('also mine'),
    };
    expect(server.read(id).fields).toEqual(expected);
    expect((await device.read(id))!.fields).toEqual(expected);
    expect(server.received).toHaveLength(1);
    expect(await device.queue()).toEqual([]);
    await device.nodes.syncServerNodeUpdate(others);
    expect((await device.read(id))!.fields).toEqual(expected);
  });

  it('asks the server for nothing while it is saved', async () => {
    const id = await device.row({ a: text('a') });
    await device.write(id, 'a', text('mine'));
    expect(device.server.stateRequests).toEqual([]);
  });

  it('is no edit any more when it leads back to where it began', async () => {
    const id = await device.row({ a: text('a') });
    device.server.isOnline = false;
    await device.write(id, 'a', text('mine'));
    await device.write(id, 'a', text('a'));
    expect(await device.queue()).toEqual([]);
  });

  it('keeps the tags and the text that two people added', async () => {
    const { server } = device;
    const tags = (...value: string[]): FieldValue => ({
      type: 'string_array',
      value,
    });
    const id = await device.row({ tags: tags('one') });
    server.isOnline = false;
    await device.write(id, 'tags', tags('one', 'mine'));
    server.change(id, writeField('tags', tags('one', 'theirs')));
    server.isOnline = true;
    await device.sync();
    const { value } = server.read(id).fields.tags as { value: string[] };
    expect([...value].sort()).toEqual(['mine', 'one', 'theirs']);
  });

  it('works for a table and for a space as for a row', async () => {
    const { server } = device;
    server.isOnline = false;
    const rename = (now: NodeAttributes) =>
      ({ ...now, name: 'Renamed' }) as NodeAttributes;
    expect(await device.nodes.updateNode(databaseId, rename)).toBe('success');
    expect(await device.nodes.updateNode(rootId, rename)).toBe('success');
    server.isOnline = true;
    expect(await device.sync()).toBe(true);
    expect(server.read(databaseId).name).toBe('Renamed');
    expect(server.read(rootId).name).toBe('Renamed');
    // Both were asked for together.
    expect(server.stateRequests).toEqual([[databaseId, rootId].sort()]);
  });

  it('is refused at once without the right to make it', async () => {
    const id = await device.row({ a: text('a') });
    device.server.isOnline = false;
    expect(
      await device.nodes.updateNode<RecordAttributes>(id, (now) => ({
        ...now,
        parentId: rootId,
      }))
    ).toBe('unauthorized');
    expect(await device.queue()).toEqual([]);
  });
});

describe('what the server sends while an edit waits', () => {
  it('goes under the edit, which stays on screen and is still sent', async () => {
    const { server } = device;
    const id = await device.row({ a: text('a'), b: text('b') });
    server.isOnline = false;
    await device.write(id, 'b', text('mine'));
    server.isOnline = true;

    const update = server.change(id, writeField('a', text('theirs')));
    await device.nodes.syncServerNodeUpdate(update);
    const expected = { a: text('theirs'), b: text('mine') };
    expect((await device.read(id))!.fields).toEqual(expected);
    expect(await device.queue()).toMatchObject([{ type: 'node.update' }]);

    await device.sync();
    expect(server.read(id).fields).toEqual(expected);
  });

  it('also when it comes for many rows at once', async () => {
    const { server } = device;
    const ids = [
      await device.row({ a: text('a'), b: text('b') }),
      await device.row({ a: text('a'), b: text('b') }),
      await device.row({ a: text('a'), b: text('b') }),
    ];
    server.isOnline = false;
    await device.write(ids[1]!, 'b', text('mine'));
    server.isOnline = true;
    const updates = ids.map((id) =>
      server.change(id, writeField('a', text('theirs')))
    );
    expect(
      await device.nodes.trySyncServerNodeUpdateBatch(updates, () => true)
    ).toBe(3);
    expect((await device.read(ids[1]!))!.fields).toEqual({
      a: text('theirs'),
      b: text('mine'),
    });
  });

  it('waits when the state cannot be asked for', async () => {
    const { server } = device;
    const id = await device.row({ a: text('a') });
    server.givesStates = false;
    await device.write(id, 'a', text('mine'));
    await expect(
      device.nodes.syncServerNodeUpdate(
        server.change(id, writeField('b', text('theirs')))
      )
    ).rejects.toThrow('state');
    expect((await device.read(id))!.fields.a).toEqual(text('mine'));
  });
});

describe('sending', () => {
  it('goes on with the others while one waits, and comes to an end', async () => {
    const { server } = device;
    const [waiting, opened] = [await device.row(), await device.row()];
    await device.nodes.readNodeState(opened);
    server.givesStates = false;
    await device.write(waiting, 'a', text('first'));
    await device.write(opened, 'a', text('second'));

    expect(await device.sync()).toBe(false);
    expect(server.read(opened).fields.a).toEqual(text('second'));
    expect(await device.queue()).toMatchObject([
      { type: 'node.edit', retries: 0 },
    ]);

    server.givesStates = true;
    expect(await device.sync()).toBe(true);
    expect(server.read(waiting).fields.a).toEqual(text('first'));
  });

  it('goes on with the others when one cannot be worked with', async () => {
    const { server, database } = device;
    const [broken, other] = [await device.row(), await device.row()];
    await device.write(broken, 'a', text('first'));
    await device.write(other, 'a', text('second'));
    await database
      .insertInto('node_states')
      .values({ id: broken, revision: '1', state: new Uint8Array([9, 9]) })
      .execute();

    expect(await device.sync()).toBe(false);
    expect(server.read(other).fields.a).toEqual(text('second'));
    expect(await device.queue()).toMatchObject([{ type: 'node.edit' }]);
    expect((await device.read(broken))!.fields.a).toEqual(text('first'));
  });

  it('makes one change of it, also when the answer is lost', async () => {
    const { server } = device;
    const id = await device.row({ a: text('a') });
    await device.write(id, 'a', text('mine'));
    server.loses = true;
    expect(await device.sync()).toBe(false);
    device.restart();
    server.loses = false;
    expect(await device.sync()).toBe(true);
    expect(server.updates.size).toBe(1);
    expect(new Set(server.received.map((mutation) => mutation.id)).size).toBe(
      1
    );
  });

  it('makes the next edit on the state that the first one brought', async () => {
    const { server } = device;
    const id = await device.row({ a: text('a') });
    await device.write(id, 'a', text('one'));
    await device.nodes.readNodeState(id);
    await device.write(id, 'b', text('two'));
    expect((await device.queue()).map(({ type }) => type)).toEqual([
      'node.update',
      'node.update',
    ]);
    await device.sync();
    expect(server.read(id).fields).toEqual({ a: text('one'), b: text('two') });
  });

  it('loses nothing that is typed while a state is on its way', async () => {
    const { server } = device;
    const id = await device.row({ a: text('') });
    const typed = async () => {
      for (let count = 1; count <= 30; count++)
        expect(await device.write(id, 'a', text(`${count}`))).toBe('success');
    };
    await Promise.all([typed(), device.sync(), device.sync()]);
    await device.sync();
    expect(server.read(id).fields.a).toEqual(text('30'));
    expect((await device.read(id))!.fields.a).toEqual(text('30'));
  });

  it('gives an edit back when the server has no such row for this person', async () => {
    const { server } = device;
    const [gone, other] = [
      await device.row({ a: text('a') }),
      await device.row(),
    ];
    server.isOnline = false;
    await device.write(gone, 'a', text('mine'));
    await device.write(other, 'a', text('kept'));
    server.docs.delete(gone);
    server.isOnline = true;

    expect(await device.sync()).toBe(true);
    expect((await device.read(gone))!.fields.a).toEqual(text('a'));
    expect(await device.undone()).toMatchObject([
      {
        type: 'node.update',
        before: { fields: { a: text('a') } },
        after: { fields: { a: text('mine') } },
      },
    ]);
    expect(server.read(other).fields.a).toEqual(text('kept'));
  });
});

describe('a deletion after an edit that waits', () => {
  const edited = async () => {
    const id = await device.row({ a: text('a') });
    device.server.isOnline = false;
    await device.write(id, 'a', text('mine'));
    await device.nodes.deleteNode(id);
    device.server.isOnline = true;
    return id;
  };

  it('takes the edit with it', async () => {
    const id = await edited();
    expect(await device.sync()).toBe(true);
    expect(device.server.docs.has(id)).toBe(false);
    expect(device.server.received.map(({ type }) => type)).toEqual([
      'node.delete',
    ]);
    expect(await device.queue()).toEqual([]);
  });

  it('brings the edit back when it is refused, and sends it', async () => {
    const id = await edited();
    device.server.answer = ({ type }) =>
      type === 'node.delete' ? MutationStatus.FORBIDDEN : MutationStatus.OK;
    expect(await device.sync()).toBe(false);
    expect((await device.read(id))!.fields.a).toEqual(text('mine'));
    expect(await device.sync()).toBe(true);
    expect(device.server.read(id).fields.a).toEqual(text('mine'));
  });

  it('comes back with the edit when it is undone, and sends it', async () => {
    const id = await edited();
    expect(await device.nodes.undoDelete(id)).toBe(true);
    expect((await device.read(id))!.fields.a).toEqual(text('mine'));
    expect(await device.sync()).toBe(true);
    expect(device.server.read(id).fields.a).toEqual(text('mine'));
    expect(device.server.received.map(({ type }) => type)).toEqual([
      'node.update',
    ]);
  });

  it.each([false, true])(
    'keeps what was written when somebody else deleted the row (%s)',
    async (keepsDeleted) => {
      device.serverInfo.keepsDeleted = keepsDeleted;
      const id = await device.row({ a: text('a') });
      device.server.isOnline = false;
      await device.write(id, 'a', text('mine'));
      await device.nodes.syncServerNodeDelete({
        id,
        rootId,
        workspaceId: 'workspace',
        deletedBy: 'other',
        deletedAt: at,
        revision: '99',
      } as SyncNodeTombstoneData);
      expect(await device.queue()).toEqual([]);
      // It can never be sent, so it is shown at once.
      const [copy, ...others] = await device.undone();
      expect(copy).toMatchObject({
        type: 'node.gone',
        node: { fields: { a: text('mine') } },
      });
      expect(copy).not.toHaveProperty('isWaiting');
      expect(others).toEqual([]);
    }
  );
});
