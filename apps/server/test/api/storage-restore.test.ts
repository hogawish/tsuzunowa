import { promises as fs } from 'node:fs';
import path from 'node:path';

import { sql } from 'kysely';
import { expect, it } from 'vitest';

import {
  copyServer,
  everythingOutside,
  never,
  nextName,
  place,
  prepare,
  type Server,
  startServer,
  useServers,
} from '../helpers/storage-servers';

useServers();

const check = async (server: Server, storageId: string, watchMs = 0) => {
  await server.check(storageId, watchMs);
  return read(server);
};
const read = async (server: Server) => {
  const [found] = await server.readStorageChecks();
  const files = await server.database
    .selectFrom('storage_check_files')
    .select(['file_id', 'kind'])
    .execute();
  const of = (kind: string) =>
    files.filter((file) => file.kind === kind).map((file) => file.file_id);
  return { ...found!, found: of('found'), lost: of('lost') };
};
const repair = async (server: Server, storageId: string) => {
  expect(await server.startStorageRepair(storageId)).toBe(true);
  await server.checksDone();
  return read(server);
};
/** What the administrator says of the server that wrote until now. */
const ruledOut = { originalCannotWrite: true };
const dropPrimary = async (server: Server, fileId: string) => {
  const { path } = await server.upload(fileId);
  await server.storage.delete(path);
};

for (const storageId of ['files', 'bucket'])
  it(`finds out what is in ${storageId} after a restore, and goes on`, async () => {
    const name = nextName();
    const { server, kept, waiting } = await prepare(name, storageId);
    const gone = await server.addFile('gone');
    await server.runStorageTransfers(never);
    const early = await server.addFile('early');
    // The one that waits is moved only after the backup.
    await server.database
      .updateTable('storage_transfers')
      .set({ status: 'pending' })
      .where('file_id', '=', waiting)
      .execute();
    await server.shutDown();
    await copyServer(name, `${name}_backup`);

    const first = await startServer(name);
    await first.runStorageTransfers(never);
    expect((await first.upload(early)).storage_id).toBe(storageId);
    const late = await first.addFile('late');
    await first.runStorageTransfers(never);
    expect((await first.upload(late)).storage_id).toBe(storageId);
    const external = first.externalStorages.get(storageId)!;
    await external.remove((await first.upload(gone)).object_key!);
    await first.claimStorage(storageId);
    await first.shutDown();

    // The database is restored, but the disk is as it was: its copy of the
    // file that was moved since is gone.
    const restored = await startServer(`${name}_backup`, name);
    await dropPrimary(restored, early);
    await restored.runForMinutes(1);
    expect((await restored.link()).stop_reason).toBe('NUMBER_IS_BEHIND');
    await expect(
      restored.resumeCheckedStorage(storageId, ruledOut)
    ).rejects.toMatchObject({ code: 'NOT_CHECKED' });

    const before = await everythingOutside();
    const result = await check(restored, storageId);
    expect(result).toMatchObject({
      state: 'done',
      error: null,
      otherServer: false,
      foreign: false,
      found: [early],
      lost: [gone],
      report: {
        waiting: { files: 1 },
        unknown: { files: 1, bytes: 'late'.length },
      },
    });
    await expect(restored.read(early)).rejects.toThrow();
    await expect(
      restored.resumeCheckedStorage(storageId, ruledOut)
    ).rejects.toMatchObject({ code: 'NOT_REPAIRED' });

    const repaired = await repair(restored, storageId);
    expect(repaired).toMatchObject({ error: null, found: [], lost: [gone] });
    expect(repaired.report!.inPlace.files).toBe(
      result.report!.inPlace.files + 1
    );
    expect(await restored.read(early)).toBe('early');
    // All of that only reads from the storage.
    expect(restored.writes).toEqual([]);
    expect(await everythingOutside()).toEqual(before);

    await restored.resumeCheckedStorage(storageId, ruledOut);
    expect((await restored.link()).stop_reason).toBeNull();
    const next = await restored.addFile('next');
    await restored.letTimePass();
    await restored.runForMinutes(2);
    expect((await restored.upload(next)).storage_id).toBe(storageId);
    // What the database does not know stays where it is.
    const contents = Object.values(await everythingOutside());
    expect(contents).toContain('late');
    expect(contents).not.toContain('deleted');
    for (const [file, content] of [
      [kept, 'kept'],
      [waiting, 'waiting'],
      [early, 'early'],
    ] as const)
      expect(await restored.read(file)).toBe(content);
    await restored.shutDown();
  });

it('works on a new machine, and shuts the old one out', async () => {
  const name = nextName();
  const { server } = await prepare(name, 'files');
  await server.shutDown();
  await copyServer(name, `${name}_new`);
  const old = await startServer(name);
  await old.claimStorage('files');

  // No proof, and a database that is behind.
  const next = await startServer(`${name}_new`);
  expect(await next.claimStorage('files')).toBeNull();
  await check(next, 'files');
  await next.resumeCheckedStorage('files', ruledOut);
  expect(await next.claimStorage('files')).toBeTruthy();

  old.writes.length = 0;
  expect(await old.claimStorage('files')).toBeNull();
  expect(old.writes).toEqual([]);
  expect(await next.claimStorage('files')).toBeTruthy();
  await old.shutDown();
  await next.shutDown();
});

for (const storageId of ['files', 'bucket'])
  for (const age of ['just been made', 'fallen behind'])
    it(`does not take ${storageId} from a server that is running with a copy that has ${age}`, async () => {
      const name = nextName();
      const { server, kept, waiting } = await prepare(name, storageId);
      await server.shutDown();
      await copyServer(name, `${name}_copy`);
      const original = await startServer(name);
      if (age === 'fallen behind') await original.claimStorage(storageId);
      const copy = await startServer(`${name}_copy`);
      const refused = async (code: string) => {
        await expect(
          copy.resumeCheckedStorage(storageId, ruledOut)
        ).rejects.toMatchObject({ code });
        expect(await copy.claimStorage(storageId)).toBeNull();
      };
      await refused('NOT_CHECKED');

      const checking = check(copy, storageId, 1500);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await original.claimStorage(storageId);
      expect(await checking).toMatchObject({ otherServer: true });
      await refused('NUMBER_IS_TAKEN');

      // It could not reach the storage during the check, but can again.
      expect(await check(copy, storageId)).toMatchObject({
        otherServer: false,
      });
      await original.claimStorage(storageId);
      await refused('CHANGED_SINCE_CHECK');

      // It was started after the check, and has raised no number yet.
      expect(await check(copy, storageId)).toMatchObject({
        otherServer: false,
      });
      original.writes.length = 0;
      const stop = original.startStorageTransfers();
      await expect
        .poll(() => original.writes)
        .toEqual([expect.stringMatching(/ put .*started/)]);
      await expect
        .poll(() => everythingOutside().then(Object.keys))
        .toContainEqual(expect.stringMatching(/started\.json$/));
      await refused('CHANGED_SINCE_CHECK');
      await stop();

      // The copy has changed nothing, whatever it still had to do.
      await copy.letTimePass();
      await copy.runForMinutes(1);
      expect(copy.writes).toEqual([]);
      await original.runForMinutes(1);
      expect((await original.link()).stop_reason).toBeNull();
      expect((await original.upload(waiting)).storage_id).toBe(storageId);
      expect(await original.read(kept)).toBe('kept');
      await original.shutDown();
      await copy.shutDown();
    });

for (const storageId of ['files', 'bucket'])
  for (const age of ['just been made', 'fallen behind'])
    it(`takes ${storageId} from a server that does not answer only once that one is ruled out, with a copy that has ${age}`, async () => {
      const name = nextName();
      const { server, kept } = await prepare(name, storageId);
      await server.shutDown();
      await copyServer(name, `${name}_copy`);
      if (age === 'fallen behind') {
        const original = await startServer(name);
        await original.claimStorage(storageId);
        await original.shutDown();
      }
      const before = await everythingOutside();
      const copy = await startServer(`${name}_copy`);
      await copy.check(storageId);
      for (const said of [undefined, {}, { originalCannotWrite: false }])
        await expect(
          copy.resumeCheckedStorage(storageId, said)
        ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_RULED_OUT' });
      expect(copy.writes).toEqual([]);
      expect(await everythingOutside()).toEqual(before);
      expect(await copy.claimStorage(storageId)).toBeNull();

      await copy.resumeCheckedStorage(storageId, ruledOut);
      expect(await copy.claimStorage(storageId)).toBeTruthy();
      expect(await copy.read(kept)).toBe('kept');
      await copy.shutDown();
    });

for (const storageId of ['files', 'bucket'])
  it(`leaves time to notice when a copy got ${storageId} by mistake`, async () => {
    const name = nextName();
    const { server, kept, waiting } = await prepare(name, storageId);
    await server.shutDown();
    await copyServer(name, `${name}_copy`);
    const original = await startServer(name);
    await original.runStorageTransfers(never);
    expect((await original.upload(waiting)).storage_id).toBe(storageId);

    // Deleted on the copy long ago, while it could only read. The original
    // cannot reach the storage all the while.
    const copy = await startServer(`${name}_copy`);
    await copy.cleanUpload(await copy.upload(kept));
    await copy.cleanUpload(await copy.upload(waiting));
    await copy.letTimePass();
    await copy.check(storageId);
    await copy.resumeCheckedStorage(storageId, ruledOut);
    // The move of this one was still open when the database was copied.
    await copy.database
      .updateTable('storage_transfers')
      .set({ next_at: new Date(), lease_until: null })
      .execute();
    await copy.runForMinutes(2);
    const { rows } = await sql<{ reason: string; days: number }>`
      SELECT reason, round(extract(epoch FROM delete_after - now()) / 86400)::int
        AS days FROM storage_deletions
      WHERE storage_id = ${storageId} AND deleted_at IS NULL ORDER BY reason
    `.execute(copy.database);
    expect(rows).toEqual([
      { reason: 'file_deleted', days: 30 },
      { reason: 'file_deleted', days: 30 },
      { reason: 'move_cancelled', days: 30 },
    ]);
    await copy.shutDown();

    // The original can only read then, but has lost nothing, and gets it back.
    expect(await original.claimStorage(storageId)).toBeNull();
    const early = await original.addFile('early');
    expect(await original.read(kept)).toBe('kept');
    expect(await original.read(waiting)).toBe('waiting');
    await original.check(storageId);
    await original.resumeCheckedStorage(storageId, ruledOut);
    await original.letTimePass();
    await original.runForMinutes(1);
    expect((await original.upload(early)).storage_id).toBe(storageId);
    expect(await original.read(kept)).toBe('kept');
    expect(await original.read(waiting)).toBe('waiting');
    await original.shutDown();
  });

it('opens files with a key that may only read, and never gets to write', async () => {
  const name = nextName();
  const { server, kept } = await prepare(name, 'bucket');
  await server.shutDown();
  await copyServer(name, `${name}_test`);
  const before = await everythingOutside();
  const test = await startServer(`${name}_test`, undefined, 'reader');
  await test.letTimePass();
  await test.runForMinutes(1);
  expect(await test.read(kept)).toBe('kept');
  expect(await check(test, 'bucket')).toMatchObject({
    error: null,
    lost: [],
  });
  await expect(
    test.resumeCheckedStorage('bucket', ruledOut)
  ).rejects.toMatchObject({
    name: 'AccessDenied',
  });
  expect(await test.claimStorage('bucket')).toBeNull();
  expect(await everythingOutside()).toEqual(before);
  await test.shutDown();

  const original = await startServer(name);
  expect(await original.claimStorage('bucket')).toBeTruthy();
  await original.shutDown();
});

it('knows a storage again that was registered after the backup', async () => {
  const name = nextName();
  const { server, kept } = await prepare(name, 'files');
  await server.shutDown();
  await copyServer(name, `${name}_backup`);
  const restored = await startServer(`${name}_backup`, name);
  const { database } = restored;
  await database.deleteFrom('storage_links').execute();
  await database.deleteFrom('storage_transfers').execute();
  const { path: at } = await restored.upload(kept);
  await database
    .updateTable('uploads')
    .set({ storage_id: 'primary', object_key: null, stored_size: null })
    .execute();
  await restored.storage.delete(at);

  await expect(restored.linkExternalStorage('files')).rejects.toMatchObject({
    code: 'LINKED_TO_ANOTHER_SERVER',
  });
  expect((await check(restored, 'files')).found).toEqual([kept]);
  await repair(restored, 'files');
  await restored.resumeCheckedStorage('files', ruledOut);
  expect(await restored.read(kept)).toBe('kept');
  expect(await restored.claimStorage('files')).toBeTruthy();
  await restored.shutDown();

  // A server that has nothing to do with it does not get it that way.
  const stranger = await prepare(nextName(), 'bucket');
  await check(stranger.server, 'files');
  await expect(
    stranger.server.resumeCheckedStorage('files', ruledOut)
  ).rejects.toMatchObject({ code: 'LINKED_TO_ANOTHER_SERVER' });
  await stranger.server.shutDown();
});

it('reports no loss when the storage goes away during a check', async () => {
  const name = nextName();
  const { server } = await prepare(name, 'files');
  const external = server.externalStorages.get('files')!;
  const list = external.list.bind(external);
  external.list = async function* (prefix) {
    yield* list(prefix);
    if (prefix === 'files/')
      await fs.rm(path.join(place.directory, 'outside'), { recursive: true });
  };
  const result = await check(server, 'files');
  expect(result).toMatchObject({
    error: 'STORAGE_NOT_CONNECTED',
    finishedAt: null,
    report: null,
  });
  await expect(
    server.resumeCheckedStorage('files', ruledOut)
  ).rejects.toMatchObject({
    code: 'NOT_CHECKED',
  });

  // One that was cut off can be started again, one that runs cannot.
  await server.database
    .updateTable('storage_checks')
    .set({ task: 'check', alive_at: new Date() })
    .execute();
  expect(await server.startStorageCheck('files')).toBe(false);
  await server.database
    .updateTable('storage_checks')
    .set({ alive_at: new Date(Date.now() - 600_000) })
    .execute();
  expect((await read(server)).state).toBe('cut_off');
  expect(await server.startStorageCheck('files')).toBe(true);
  await server.checksDone();
  await server.shutDown();
});
