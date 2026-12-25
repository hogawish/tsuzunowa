import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { Upload } from '@tus/server';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { tusConfigSchema } from '@colanode/server/lib/config/storage';
import { isMissingUpload } from '@colanode/server/lib/personal-uploads';
import { FileSystemStorage } from '@colanode/server/lib/storage/fs';

let base: string;
let storage: FileSystemStorage;

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'file-storage-'));
  await mkdir(path.join(base, 'data', 'files'), { recursive: true });
  await writeFile(path.join(base, 'outside.txt'), 'kept');
  await writeFile(path.join(base, 'data', 'files', 'inside.txt'), 'kept');
  storage = new FileSystemStorage(
    { type: 'file', directory: path.join(base, 'data') },
    tusConfigSchema.parse({
      locker: { type: 'memory' },
      cache: { type: 'none' },
    })
  );
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const outside = [
  '../outside.txt',
  'files/../../outside.txt',
  'avatars/../files/inside.txt',
  '/outside.txt',
  '..',
];

it.each(outside)('keeps %j out of file storage', async (name) => {
  const missing = expect.objectContaining({ code: 'ENOENT' });
  await expect(storage.download(name)).rejects.toEqual(missing);
  await expect(storage.delete(name)).rejects.toEqual(missing);
  await expect(
    storage.upload(name, Buffer.from('changed'), 'text/plain')
  ).rejects.toEqual(missing);

  const store = storage.tusStore;
  const calls = [
    () => store.create(new Upload({ id: name, size: 7, offset: 0 })),
    () => store.write(Readable.from(['changed']), name, 0),
    () => store.getUpload(name),
    () => store.declareUploadLength(name, 7),
    () => store.remove(name),
  ];
  for (const call of calls)
    await expect(call()).rejects.toSatisfy(isMissingUpload);

  for (const file of ['outside.txt', 'data/files/inside.txt'])
    expect(await readFile(path.join(base, file), 'utf8')).toBe('kept');
});

it('reads, writes, and removes files inside the directory', async () => {
  const name = 'files/workspace/file_1..資料 A';
  await storage.upload(name, Buffer.from('saved'), 'text/plain');
  const { stream } = await storage.download(name);
  expect(Buffer.concat(await stream.toArray()).toString()).toBe('saved');
  await storage.delete(name);
  await expect(storage.delete(name)).rejects.toMatchObject({ code: 'ENOENT' });
});
