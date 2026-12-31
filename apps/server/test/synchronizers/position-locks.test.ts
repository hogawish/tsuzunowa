import { type Kysely, sql } from 'kysely';
import { beforeAll, expect, it } from 'vitest';

import { generateId, IdType } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { applyNodeArchive } from '@colanode/server/lib/node-archives';
import { calculateSpace } from '@colanode/server/lib/record-results';
import { NodeArchivesSynchronizer } from '@colanode/server/synchronizers/node-archives';
import type { AccountContext } from '@colanode/server/types/api';

import {
  createAccount,
  createDevice,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

type Db = Kysely<DatabaseSchema>;

let scope: { workspaceId: string; userId: string };
let account: AccountContext;
let rootId: string;

beforeAll(async () => {
  const owner = await createAccount();
  const { device } = await createDevice({ accountId: owner.id });
  account = { id: owner.id, deviceId: device.id };
  const workspace = await createWorkspace({ createdBy: owner.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account: owner,
    role: 'owner',
  });
  scope = { workspaceId: workspace.id, userId: user.id };
  rootId = await createSpaceNode(scope);
});

const write = (db: Db, root: string, count = 1) =>
  db
    .insertInto('node_updates')
    .values(
      Array.from({ length: count }, () => ({
        id: generateId(IdType.Update),
        node_id: generateId(IdType.Page),
        root_id: root,
        workspace_id: scope.workspaceId,
        data: new YDoc().getState(),
        created_at: new Date(),
        created_by: scope.userId,
      }))
    )
    .execute();

/** The locks on positions that this transaction holds. */
const readLocks = async (db: Db) => {
  const { rows } = await sql<{ mode: string }>`
    SELECT mode FROM pg_locks
    WHERE locktype = 'advisory' AND pid = pg_backend_pid()
      AND classid::bigint BETWEEN ${0x54600000} AND ${0x546100ff}
  `.execute(db);
  return rows.map((row) => row.mode);
};

it('lets several people write in one space at the same time', async () => {
  const open = await Promise.all(
    Array.from({ length: 5 }, () => database.startTransaction().execute())
  );
  try {
    for (const trx of open) {
      await sql`SET LOCAL lock_timeout = '200ms'`.execute(trx);
      await write(trx, rootId);
    }
    // Shared, so that nobody can wait for one of them.
    for (const trx of open)
      expect(await readLocks(trx)).toEqual(['ShareLock', 'ShareLock']);
  } finally {
    for (const trx of open) await trx.rollback().execute();
  }
});

it('takes no further lock for further rows of the same space', async () => {
  const other = await createSpaceNode(scope);
  await database.transaction().execute(async (trx) => {
    for (let index = 0; index < 20; index++) await write(trx, rootId, 200);
    expect(await readLocks(trx)).toHaveLength(2);
    for (let index = 0; index < 20; index++)
      await write(trx, index % 2 ? rootId : other);
    expect(await readLocks(trx)).toHaveLength(3);
  });
});

it('numbers archives of a space in the order in which they are saved', async () => {
  const pages = await Promise.all(
    Array.from({ length: 8 }, () =>
      createPageNode({ ...scope, parentId: rootId, rootId })
    )
  );
  const received: string[] = [];
  let cursor = '0';
  const readOn = async () => {
    const output = await new NodeArchivesSynchronizer(
      'test',
      { ...scope, accountId: account.id, deviceId: account.deviceId },
      { type: 'node.archives', rootId },
      cursor
    ).fetchData();
    for (const { data } of output?.items ?? []) received.push(data.nodeId);
    cursor = output?.items.at(-1)?.cursor ?? cursor;
  };
  let isWriting = true;
  const reading = (async () => {
    while (isWriting) await readOn();
  })();
  const archive = async (nodeId: string) => {
    for (;;) {
      try {
        return await applyNodeArchive(scope.workspaceId, account, {
          nodeId,
          archived: true,
        });
      } catch (error) {
        // Asked to try again after three times.
        if (!String(error).includes('busy')) throw error;
      }
    }
  };
  try {
    await Promise.all(pages.map(archive));
  } finally {
    isWriting = false;
    await reading;
  }
  await readOn();
  expect(received.sort()).toEqual(pages.sort());

  const [waiting, elsewhere] = [
    await createPageNodeIn(rootId),
    await createPageNodeIn(await createSpaceNode(scope)),
  ];
  // The second one cannot take a number before the first is done.
  const trx = await database.startTransaction().execute();
  try {
    await sql`
      UPDATE node_paths SET level = 0
      WHERE ancestor_id = ${rootId} AND descendant_id = ${rootId}
    `.execute(trx);
    const readNumber = async () =>
      (
        await sql<{ last_value: string }>`
          SELECT last_value FROM node_archives_revision_sequence
        `.execute(database)
      ).rows[0]!.last_value;
    const before = await readNumber();
    const second = archive(waiting);
    await archive(elsewhere);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(BigInt(await readNumber())).toBe(BigInt(before) + 1n);
    await trx.rollback().execute();
    await second;
    expect(BigInt(await readNumber())).toBe(BigInt(before) + 2n);
  } finally {
    if (!trx.isRolledBack) await trx.rollback().execute();
  }
});

const createPageNodeIn = (root: string) =>
  createPageNode({ ...scope, parentId: root, rootId: root });

it('lets one server at a time number the results of a space', async () => {
  await database.connection().execute(async (db) => {
    const key = sql`730093, hashtext(${rootId})`;
    await sql`SELECT pg_advisory_lock(${key})`.execute(db);
    try {
      expect(await calculateSpace(rootId)).toBe(false);
    } finally {
      await sql`SELECT pg_advisory_unlock(${key})`.execute(db);
    }
  });
  expect(await calculateSpace(rootId)).toBe(true);
});
