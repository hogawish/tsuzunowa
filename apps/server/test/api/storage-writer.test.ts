import { promises as fs } from 'node:fs';
import path from 'node:path';

import { expect, it, vi } from 'vitest';

import {
  copyServer,
  everythingOutside,
  nextName,
  place,
  prepare,
  type Server,
  startServer,
  useServers,
} from '../helpers/storage-servers';

useServers();

const takeOver = async (server: Server, storageId: string) => {
  await server.check(storageId);
  await server.resumeCheckedStorage(storageId, { originalCannotWrite: true });
};

for (const storageId of ['files', 'bucket'])
  for (const original of ['running', 'stopped'])
    it(`changes nothing in ${storageId} from a copy of the database while the original is ${original}`, async () => {
      const name = nextName();
      const { server, kept, waiting } = await prepare(name, storageId);
      // Stopped in good order, with nothing half done.
      await server.shutDown();
      await copyServer(name, `${name}_copy`);

      let first: Server | undefined;
      if (original === 'running') {
        first = await startServer(name);
        expect(await first.claimStorage(storageId)).toBeTruthy();
        expect(await first.claimStorage(storageId)).toBeTruthy();
      }
      const before = await everythingOutside();
      const copy = await startServer(`${name}_copy`);
      await copy.runForMinutes(4);
      await copy.letTimePass();
      await copy.runForMinutes(1);
      expect(copy.writes).toEqual([]);
      expect(await everythingOutside()).toEqual(before);
      expect(await copy.read(kept)).toBe('kept');
      await copy.shutDown();

      // The original goes on where it was, also after a restart.
      first ??= await startServer(name);
      await first.runForMinutes(2);
      expect(await first.read(kept)).toBe('kept');
      expect((await first.upload(waiting)).storage_id).toBe(storageId);
      const files = Object.entries(await everythingOutside())
        .filter(([key]) => !key.includes('tsuzunowa-link'))
        .map(([, content]) => content);
      expect(files.sort()).toEqual(['kept', 'waiting']);
      await first.shutDown();
    });

it('lets an administrator make another server the one that writes', async () => {
  const name = nextName();
  const { server, kept, waiting } = await prepare(name, 'files');
  await server.shutDown();
  await copyServer(name, `${name}_new`);

  // The proof does not count when it is copied to the new disk.
  await fs.cp(
    path.join(place.directory, `identity-${name}`),
    path.join(place.directory, `identity-${name}_new`),
    { recursive: true, preserveTimestamps: true }
  );
  let next = await startServer(`${name}_new`);
  await next.runForMinutes(1);
  expect(next.writes).toEqual([]);

  // Cut off at each point, and done again.
  const external = next.externalStorages.get('files')!;
  for (const method of ['create', 'remove'] as const)
    for (const when of ['before', 'after']) {
      const real = external[method];
      vi.spyOn(external, method).mockImplementationOnce(
        async (...input: [string, string]) => {
          if (when === 'after') await real(...input);
          throw new Error('cut off');
        }
      );
      await expect(takeOver(next, 'files')).rejects.toThrow('cut off');
      expect(await next.claimStorage('files')).toBeNull();
      external[method] = real as never;
    }
  await takeOver(next, 'files');
  await next.shutDown();
  next = await startServer(`${name}_new`);
  await next.runForMinutes(2);
  expect((await next.upload(waiting)).storage_id).toBe('files');

  // The one before it is out, whatever it still has to do.
  const before = await everythingOutside();
  const old = await startServer(name);
  await old.runForMinutes(2);
  expect(old.writes).toEqual([]);
  expect(await everythingOutside()).toEqual(before);
  expect((await old.link()).stop_reason).toBe('NUMBER_IS_BEHIND');
  expect(await old.read(kept)).toBe('kept');
  await old.shutDown();
  expect(await next.claimStorage('files')).toBeTruthy();
  await next.shutDown();
});

it('only reads with a database that has fallen behind', async () => {
  const name = nextName();
  const { server } = await prepare(name, 'files');
  await server.shutDown();
  await copyServer(name, `${name}_old`);
  const first = await startServer(name);
  await first.claimStorage('files');
  await first.claimStorage('files');
  const old = await startServer(`${name}_old`);
  await old.runForMinutes(1);
  expect(old.writes).toEqual([]);
  await old.shutDown();

  // An older database on the server that writes, as after a restore.
  const restored = await startServer(`${name}_old`, name);
  await restored.runForMinutes(2);
  expect(restored.writes).toEqual([]);
  expect((await restored.link()).stop_reason).toBe('NUMBER_IS_BEHIND');
  await restored.shutDown();
  expect(await first.claimStorage('files')).toBeTruthy();
  await first.shutDown();
});

it('only reads once the proof is gone, until it is confirmed again', async () => {
  const name = nextName();
  const { server, waiting } = await prepare(name, 'files');
  await server.shutDown();
  await fs.rm(path.join(place.directory, `identity-${name}`), {
    recursive: true,
  });
  const again = await startServer(name);
  await again.runForMinutes(2);
  expect(again.writes).toEqual([]);
  await takeOver(again, 'files');
  await again.runForMinutes(1);
  expect((await again.upload(waiting)).storage_id).toBe('files');
  await again.shutDown();
});

it('needs a directory of its own for the proof', async () => {
  const { storageConfigSchema } =
    await import('@colanode/server/lib/config/storage');
  const accepts = (identityDirectory: string) =>
    storageConfigSchema.safeParse({
      provider: { type: 'file', directory: '/srv/files' },
      transfer: { identityDirectory },
    }).success;
  expect(accepts('/srv/identity')).toBe(true);
  expect(accepts('/srv/files-identity')).toBe(true);
  expect(accepts('/srv/files')).toBe(false);
  expect(accepts('/srv/files/identity')).toBe(false);
});
