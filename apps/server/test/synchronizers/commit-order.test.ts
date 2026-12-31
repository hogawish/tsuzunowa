import { sql, type Kysely, type Transaction } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  generateId,
  IdType,
  richTextContentSchema,
  type SynchronizerInput,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { renewHistory } from '@colanode/server/lib/node-history';
import type { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import { CollaborationSynchronizer } from '@colanode/server/synchronizers/collaborations';
import { DocumentUpdateSynchronizer } from '@colanode/server/synchronizers/document-updates';
import { NodeInteractionSynchronizer } from '@colanode/server/synchronizers/node-interactions';
import { NodeReactionSynchronizer } from '@colanode/server/synchronizers/node-reactions';
import { NodeTombstoneSynchronizer } from '@colanode/server/synchronizers/node-tombstones';
import { NodeUpdatesSynchronizer } from '@colanode/server/synchronizers/node-updates';
import { RecordActivitySynchronizer } from '@colanode/server/synchronizers/record-activity';
import { UserSynchronizer } from '@colanode/server/synchronizers/users';
import type { ConnectedUser } from '@colanode/server/types/users';

import {
  createAccount,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

type Db = Kysely<DatabaseSchema>;
type Stream = {
  /** Writes one row and returns what the device is to receive for it. */
  write: (db: Db) => Promise<string>;
  read: (cursor: string) => BaseSynchronizer<SynchronizerInput>;
  received: (data: never) => string;
};

let user: ConnectedUser;
let account: Awaited<ReturnType<typeof createAccount>>;
let rootId: string;

beforeAll(async () => {
  account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const member = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  user = {
    userId: member.id,
    workspaceId: workspace.id,
    accountId: account.id,
    deviceId: generateId(IdType.Device),
  };
  rootId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: member.id,
  });
});

const place = (root = rootId) => ({
  root_id: root,
  workspace_id: user.workspaceId,
});
const made = () => ({ created_at: new Date(), created_by: user.userId });

const writeNodeUpdate = async (db: Db, root = rootId) => {
  const nodeId = generateId(IdType.Page);
  await db
    .insertInto('node_updates')
    .values({
      id: generateId(IdType.Update),
      node_id: nodeId,
      data: new YDoc().getState(),
      ...place(root),
      ...made(),
    })
    .execute();
  return nodeId;
};

const writeRecordBody = async (db: Db) => {
  const id = generateId(IdType.Record);
  const { revision } = await db
    .insertInto('document_updates')
    .values({
      id: generateId(IdType.Update),
      document_id: id,
      data: new YDoc().update(richTextContentSchema, {
        type: 'rich_text',
        blocks: {
          a: {
            id: 'a',
            type: 'paragraph',
            parentId: id,
            index: 'a0',
            content: [{ type: 'text', text: 'hello' }],
          },
        },
      })!,
      ...place(),
      ...made(),
    })
    .returning('revision')
    .executeTakeFirstOrThrow();
  await db
    .insertInto('nodes')
    .values({
      id,
      attributes: JSON.stringify({ type: 'record', parentId: rootId }),
      revision,
      ...place(),
      ...made(),
    })
    .execute();
  await db
    .insertInto('documents')
    .values({
      id,
      workspace_id: user.workspaceId,
      content: JSON.stringify({ type: 'rich_text', blocks: {} }),
      revision,
      ...made(),
    })
    .execute();
  return id;
};

const nodeUpdates = (cursor: string, root = rootId) =>
  new NodeUpdatesSynchronizer(
    'test',
    user,
    { type: 'node.updates', rootId: root },
    cursor
  );

const streams: Record<string, Stream> = {
  'node.updates': {
    write: writeNodeUpdate,
    read: nodeUpdates,
    received: (data: { nodeId: string }) => data.nodeId,
  },
  'document.updates.text': {
    write: writeRecordBody,
    read: (cursor) =>
      new DocumentUpdateSynchronizer(
        'test',
        user,
        { type: 'document.updates.text', rootId },
        cursor
      ),
    received: (data: { documentId: string }) => data.documentId,
  },
  'record.activity': {
    write: writeRecordBody,
    read: (cursor) =>
      new RecordActivitySynchronizer(
        'test',
        user,
        { type: 'record.activity', rootId },
        cursor
      ),
    received: (data: { nodeId: string }) => data.nodeId,
  },
  'node.tombstones': {
    write: async (db) => {
      const id = generateId(IdType.Page);
      await db
        .insertInto('node_tombstones')
        .values({
          id,
          deleted_at: new Date(),
          deleted_by: user.userId,
          ...place(),
        })
        .execute();
      return id;
    },
    read: (cursor) =>
      new NodeTombstoneSynchronizer(
        'test',
        user,
        { type: 'node.tombstones', rootId },
        cursor
      ),
    received: (data: { id: string }) => data.id,
  },
  'node.reactions': {
    write: async (db) => {
      const id = generateId(IdType.Message);
      await db
        .insertInto('node_reactions')
        .values({
          node_id: id,
          collaborator_id: user.userId,
          reaction: 'thumbs_up',
          created_at: new Date(),
          ...place(),
        })
        .execute();
      return id;
    },
    read: (cursor) =>
      new NodeReactionSynchronizer(
        'test',
        user,
        { type: 'node.reactions', rootId },
        cursor
      ),
    received: (data: { nodeId: string }) => data.nodeId,
  },
  'node.interactions': {
    write: async (db) => {
      const id = generateId(IdType.Page);
      await db
        .insertInto('node_interactions')
        .values({
          node_id: id,
          collaborator_id: user.userId,
          first_seen_at: new Date(),
          ...place(),
        })
        .execute();
      return id;
    },
    read: (cursor) =>
      new NodeInteractionSynchronizer(
        'test',
        user,
        { type: 'node.interactions', rootId },
        cursor
      ),
    received: (data: { nodeId: string }) => data.nodeId,
  },
  collaborations: {
    write: async (db) => {
      const id = generateId(IdType.Space);
      await db
        .insertInto('collaborations')
        .values({
          node_id: id,
          collaborator_id: user.userId,
          workspace_id: user.workspaceId,
          role: 'viewer',
          ...made(),
        })
        .execute();
      return id;
    },
    read: (cursor) =>
      new CollaborationSynchronizer(
        'test',
        user,
        { type: 'collaborations' },
        cursor
      ),
    received: (data: { nodeId: string }) => data.nodeId,
  },
  users: {
    write: async (db) => {
      const id = generateId(IdType.User);
      await db
        .insertInto('users')
        .values({
          id,
          account_id: generateId(IdType.Account),
          workspace_id: user.workspaceId,
          role: 'collaborator',
          name: 'Later member',
          email: `${id}@example.com`,
          status: 1,
          max_file_size: '0',
          storage_limit: '0',
          ...made(),
        })
        .execute();
      return id;
    },
    read: (cursor) =>
      new UserSynchronizer('test', user, { type: 'users' }, cursor),
    received: (data: { id: string }) => data.id,
  },
};

/** Reads as a device does: on from the last cursor, until nothing is left. */
const createDevice = ({ read, received }: Stream) => {
  let cursor = '0';
  return async () => {
    const ids: string[] = [];
    for (;;) {
      const output = await read(cursor).fetchData();
      if (!output) return ids;
      ids.push(...output.items.map(({ data }) => received(data as never)));
      cursor = output.items.at(-1)!.cursor;
    }
  };
};

/** A transaction that stays open until it is told how to end. */
const openTransaction = async <T>(work: (db: Db) => Promise<T>) => {
  const trx = await database.startTransaction().execute();
  return { trx, result: await work(trx) };
};

describe.each(Object.entries(streams))('%s', (_, stream) => {
  it('brings a change that was numbered first and committed last', async () => {
    const readOn = createDevice(stream);
    await readOn();

    const slow = await openTransaction(stream.write);
    const quick = await stream.write(database);
    const before = await readOn();
    await slow.trx.commit().execute();
    const after = await readOn();

    expect([...before, ...after]).toEqual([slow.result, quick]);
  });

  it('goes on where a transaction gives up its change', async () => {
    const readOn = createDevice(stream);
    await readOn();

    const slow = await openTransaction(stream.write);
    const quick = await stream.write(database);
    await slow.trx.rollback().execute();

    expect(await readOn()).toEqual([quick]);
  });
});

const createNodeDevice = (root: string) =>
  createDevice({
    ...streams['node.updates']!,
    read: (cursor) => nodeUpdates(cursor, root),
  });

it('waits for a history that is numbered again, and its copies follow', async () => {
  const stream = streams['document.updates.text']!;
  const id = await writeRecordBody(database);
  await sql`
    INSERT INTO document_history (document_id, revision, captured_at, content)
    SELECT id, revision, now(), content FROM documents WHERE id = ${id}
  `.execute(database);
  const readOn = createDevice(stream);
  await readOn();

  const slow = await openTransaction((trx) =>
    renewHistory(trx as Transaction<DatabaseSchema>, [id], rootId)
  );
  const quick = await stream.write(database);
  const before = await readOn();
  await slow.trx.commit().execute();
  const after = await readOn();

  expect([...before, ...after]).toEqual([id, quick]);
  const { rows } = await sql`
    SELECT 1 FROM document_history h
    JOIN documents d ON d.id = h.document_id AND d.revision = h.revision
    JOIN document_updates u
      ON u.document_id = h.document_id AND u.revision = h.revision
    WHERE h.document_id = ${id}
  `.execute(database);
  expect(rows).toHaveLength(1);
});

it('waits only for what is written in the same space', async () => {
  const [other, third] = [generateId(IdType.Space), generateId(IdType.Space)];
  const slow = await openTransaction(async (db) => {
    await writeNodeUpdate(db, other);
    await writeNodeUpdate(db, third);
  });
  const readHere = createNodeDevice(rootId);
  await readHere();
  const here = await writeNodeUpdate(database);
  // In both of the spaces that the transaction writes in, also in the second.
  const waiting = [
    await writeNodeUpdate(database, other),
    await writeNodeUpdate(database, third),
  ];

  expect(await readHere()).toEqual([here]);
  expect(await createNodeDevice(other)()).toEqual([]);
  expect(await createNodeDevice(third)()).toEqual([]);

  await slow.trx.rollback().execute();
  expect(await createNodeDevice(other)()).toEqual([waiting[0]]);
  expect(await createNodeDevice(third)()).toEqual([waiting[1]]);
});

it('still waits after a part of the transaction was taken back', async () => {
  const readOn = createDevice(streams['node.updates']!);
  await readOn();
  const trx = await database.startTransaction().execute();
  const point = await trx.savepoint('part').execute();
  await writeNodeUpdate(point);
  await point.rollbackToSavepoint('part').execute();
  const slow = await writeNodeUpdate(trx);
  const quick = await writeNodeUpdate(database);

  const before = await readOn();
  await trx.commit().execute();
  expect([...before, ...(await readOn())]).toEqual([slow, quick]);
});
