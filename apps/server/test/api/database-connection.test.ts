import { Readable } from 'node:stream';

import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import {
  database,
  withMigrationLock,
  withUploadFileLock,
} from '@colanode/server/data/database';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createFileNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();

// An error that nobody listens for fails the whole run, as it stops a server.

const other = new pg.Client({ connectionString: process.env.POSTGRES_URL });
beforeAll(async () => {
  await other.connect();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await other.end();
});

/** Cuts a connection off, as a restart of the database does. */
const cutOff = async (pid: number) => {
  await other.query('select pg_terminate_backend($1)', [pid]);
  await expect
    .poll(
      async () =>
        (
          await other.query('select 1 from pg_stat_activity where pid = $1', [
            pid,
          ])
        ).rowCount,
      { timeout: 30_000 }
    )
    .toBe(0);
};

const readPid = async (db: typeof database) => {
  const { rows } = await sql<{ pid: number }>`
    SELECT pg_backend_pid() AS pid`.execute(db);
  return rows[0]!.pid;
};

const findLock = async (key: string) => {
  const { rows } = await other.query<{ pid: number }>(
    `select pid from pg_locks where locktype = 'advisory' and granted
      and (classid::bigint << 32 | objid::bigint) = hashtextextended($1, 0)`,
    [key]
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.pid;
};

/** The very next query may still get the lost connection, and fails with it. */
const works = () =>
  expect
    .poll(() => readPid(database).catch(() => 0), { timeout: 30_000 })
    .toBeGreaterThan(0);

it('goes on when a connection is lost that nothing uses', async () => {
  await cutOff(await readPid(database));
  await works();
});

it('goes on when a connection is lost between two steps of a change', async () => {
  await expect(
    database.transaction().execute(async (trx) => {
      await cutOff(await readPid(trx));
      await readPid(trx);
    })
  ).rejects.toThrow();
  await works();
});

it('goes on when a connection is lost during a query', async () => {
  await database.connection().execute(async (db) => {
    const pid = await readPid(db);
    const query = expect(
      sql`SELECT pg_sleep(60)`.execute(db)
    ).rejects.toThrow();
    await cutOff(pid);
    await query;
  });
  await works();
});

it('lets nobody else have a file while the work on it goes on', async () => {
  let ended = false;
  const work = withUploadFileLock('lost', async () => {
    await cutOff(await findLock('tsuzunowa:upload:lost'));
    expect(
      await withUploadFileLock('lost', async () => 'too early')
    ).toBeNull();
    expect(await withUploadFileLock('another', async () => 'free')).toEqual({
      result: 'free',
    });
    ended = true;
  });
  // Another server may have started on it, so it does not count as done.
  await expect(work).rejects.toMatchObject({ code: 'LOCK_LOST' });
  expect(ended).toBe(true);
  expect(await withUploadFileLock('lost', async () => 'later')).toEqual({
    result: 'later',
  });
});

it('tells a migration that its lock is lost', async () => {
  await expect(
    withMigrationLock('lost', async (assertLease) => {
      await assertLease();
      await cutOff(await findLock('tsuzunowa:notion-migration:lost'));
      await assertLease();
    })
  ).rejects.toThrow('migration-lock-lost');
  // Also when it did not ask again before its end.
  await expect(
    withMigrationLock('lost', async () =>
      cutOff(await findLock('tsuzunowa:notion-migration:lost'))
    )
  ).rejects.toThrow('migration-lock-lost');
  await works();
});

for (const kind of ['team', 'personal'] as const)
  it(`keeps an upload to a ${kind} workspace that lost its lock on the way`, async () => {
    const account = await createAccount();
    const { id: workspaceId } = await createWorkspace({
      createdBy: account.id,
    });
    await database
      .updateTable('workspaces')
      .set({ kind })
      .where('id', '=', workspaceId)
      .execute();
    const { id: userId } = await createUser({
      workspaceId,
      account,
      role: 'owner',
    });
    const { token } = await createDevice({ accountId: account.id });
    const rootId = await createSpaceNode({ workspaceId, userId });
    const fileId = await createFileNode({
      workspaceId,
      userId,
      parentId: rootId,
      rootId,
      size: 10,
    });
    const url = `/client/v1/workspaces/${workspaceId}/files/${fileId}/tus`;
    const headers = { ...buildAuthHeader(token), 'Tus-Resumable': '1.0.0' };
    const started = await app.inject({
      method: 'POST',
      url,
      headers: { ...headers, 'Upload-Length': '10' },
    });
    expect(started.statusCode).toBe(201);

    const sent = await app.inject({
      method: 'PATCH',
      url,
      headers: {
        ...headers,
        'Upload-Offset': '0',
        'Content-Type': 'application/offset+octet-stream',
        'Content-Length': '10',
      },
      payload: Readable.from(
        (async function* () {
          yield Buffer.from('first');
          await cutOff(await findLock(`tsuzunowa:upload:${fileId}`));
          yield Buffer.from('later');
        })(),
        { objectMode: false }
      ),
    });
    // The first kind has answered by the time that the lock is looked at.
    expect(sent.statusCode).toBe(kind === 'team' ? 200 : 500);

    // Either way the file is whole, and the client learns that when it asks.
    const { uploaded_at } = await database
      .selectFrom('uploads')
      .select('uploaded_at')
      .where('file_id', '=', fileId)
      .executeTakeFirstOrThrow();
    expect(uploaded_at).not.toBeNull();
    const asked = await app.inject({ method: 'HEAD', url, headers });
    expect(asked.statusCode).toBe(200);
    expect(asked.headers['upload-offset']).toBe('10');
  });
