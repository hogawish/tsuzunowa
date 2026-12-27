import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { sql } from 'kysely';
import { afterEach, expect, it } from 'vitest';

import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { checkLimit } from '@colanode/server/lib/usage/limits';
import { readDatabaseRights } from '@colanode/server/lib/usage/sources';
import {
  findMount,
  parseMounts,
  readDisks,
  readStorage,
  readStorageUse,
} from '@colanode/server/lib/usage/storage-use';

const original = { storage: config.storage.provider, usage: config.usage };
afterEach(() => {
  config.storage.provider = original.storage;
  config.usage = original.usage;
});

it('finds the disk that holds a path', () => {
  const mounts = parseMounts(
    [
      '1 0 0:52 / / rw - overlay overlay rw',
      '2 1 8:48 /volumes/a /app/data rw master:3 - ext4 /dev/sdd rw',
      '3 1 8:16 / /app/data/with\\040space rw - ext4 /dev/sdb rw',
      '',
    ].join('\n')
  );
  const device = (file: string) => findMount(mounts, file)?.device;
  expect(device('/app/data/files')).toBe('8:48');
  expect(device('/app/data')).toBe('8:48');
  expect(device('/app/database')).toBe('0:52');
  expect(device('/app/data/with space/x')).toBe('8:16');
  expect(findMount([], '/')).toBeUndefined();
});

it('warns about a limit that the operator chose', () => {
  config.usage = { ...config.usage, warnPercent: 80, criticalPercent: 95 };
  const level = (used: number) => checkLimit('database', used, 1000).level;
  expect([799, 800, 949, 950, 2000].map(level)).toEqual([
    'ok',
    'warning',
    'warning',
    'critical',
    'critical',
  ]);
});

it('measures what arrived of an unfinished upload', () =>
  database.transaction().execute(async (trx) => {
    await sql`CREATE TEMP TABLE uploads
      (LIKE public.uploads INCLUDING DEFAULTS) ON COMMIT DROP`.execute(trx);
    const directory = await mkdtemp(path.join(tmpdir(), 'usage-'));
    try {
      config.storage.provider = { type: 'file', directory };
      const add = (id: string, size: number, done: boolean) =>
        sql`
        INSERT INTO uploads (file_id, upload_id, workspace_id, root_id,
          mime_type, size, path, version_id, created_at, created_by, uploaded_at)
        VALUES (${id}, ${id}, 'w', 'r', 'text/plain', ${size}, ${'files/' + id},
          'v', now(), 'u', ${done ? new Date() : null})`.execute(trx);
      await add('done', 1000, true);
      await add('started', 900, false);
      await add('waiting', 800, false);
      await mkdir(path.join(directory, 'files'));
      await writeFile(path.join(directory, 'files/started'), 'x'.repeat(40));

      const rights = await readDatabaseRights(trx);
      const use = await readStorageUse(trx, rights);
      expect(use).toMatchObject({
        type: 'file',
        attachments: { files: 1, bytes: 1000 },
        uploading: { files: 2, bytes: 40 },
        copyBytes: 0,
      });
      expect(use.database.bytes).toBeGreaterThan(use.database.indexBytes);
      expect(use.database.logBytes).toBeGreaterThan(0);

      // Without the right it is unknown, which is not zero.
      const { levels } = await readStorage(trx, { ...rights, wal: false });
      expect(levels).toMatchObject({
        'storage.attachments': 1000,
        'storage.uploading': 40,
      });
      expect(levels).not.toHaveProperty('database.wal');
    } finally {
      await rm(directory, { recursive: true });
    }
  }));

it('gives free space also before the first upload, and says what it cannot see', async () => {
  const directory = path.join(tmpdir(), 'not', 'there', 'yet');
  config.storage.provider = { type: 'file', directory };
  const { disks, unseen } = await readDisks(database);
  expect(disks[0]?.holds).toContain('attachments');
  expect(disks[0]?.freeBytes).toBeGreaterThan(0);
  // Each is on a disk that was read, or named as one that was not.
  expect(
    [...disks.flatMap(({ holds }) => holds), ...unseen].toSorted()
  ).toEqual(['attachments', 'database']);
});
