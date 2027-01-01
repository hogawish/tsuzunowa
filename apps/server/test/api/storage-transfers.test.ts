import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';

import { sql } from 'kysely';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';

// The settings are global to a database, and the storages to a configuration.
// Use separate ones so that parallel tests cannot change them.
const place = await vi.hoisted(async () => {
  const { default: pg } = await import('pg');
  const { mkdtempSync, readFileSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const url = new URL(process.env.POSTGRES_URL!);
  if (url.pathname !== '/colanode_test')
    throw new Error('Expected test database');
  const names = ['', '_copy'].map(
    (suffix) => `storage_transfers_${process.pid}${suffix}`
  );
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  try {
    for (const name of names) await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  const [main, copy] = names.map((name) => {
    url.pathname = '/' + name;
    return url.toString();
  });
  const directory = mkdtempSync(tmpdir() + '/storage-transfers-');
  const config = JSON.parse(readFileSync(process.env.CONFIG!, 'utf8'));
  config.storage.provider.directory = directory + '/server';
  config.storage.external = [
    {
      id: 'files',
      provider: { type: 'file', directory: directory + '/outside' },
    },
  ];
  config.storage.transfer = { identityDirectory: directory + '/identity' };
  config.trash = { days: 0 };
  writeFileSync(directory + '/config.json', JSON.stringify(config));
  process.env.CONFIG = directory + '/config.json';
  process.env.POSTGRES_URL = main;
  return { directory, main: main!, copy: copy! };
});

const disk = vi.hoisted(() => ({ free: 0.5 }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    statfs: async () => ({ blocks: 1e9, bavail: 1e9 * disk.free, bsize: 4096 }),
  };
});

import { generateId, IdType, type StorageRule } from '@colanode/core';
import { database, migrate } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { deleteNodeFromMutation } from '@colanode/server/lib/nodes';
import { fileStorages, storage } from '@colanode/server/lib/storage';
import { externalStorages } from '@colanode/server/lib/storage/external';
import { runDeletions } from '@colanode/server/lib/storage/external/deletions';
import {
  claimStorage,
  linkExternalStorage,
} from '@colanode/server/lib/storage/external/link';
import { askToWaitForRoom } from '@colanode/server/lib/storage/external/room';
import { ExternalS3Storage } from '@colanode/server/lib/storage/external/s3';
import {
  makeRoom,
  runStorageTransfers,
  startStorageTransfers,
} from '@colanode/server/lib/storage/external/service';
import {
  decideStorage,
  readStorageSettings,
  saveStorageSettings,
} from '@colanode/server/lib/storage/external/settings';
import { S3Storage } from '@colanode/server/lib/storage/s3';
import {
  grantFileAccess,
  readStoredFile,
} from '@colanode/server/lib/storage/stored-files';
import { cleanUpload } from '@colanode/server/lib/storage/upload-cleanup';
import { jobService } from '@colanode/server/services/job-service';

import { startFakeS3 } from '../helpers/fake-s3';
import {
  createAccount,
  createFileNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const outside = path.join(place.directory, 'outside');
const everything: StorageRule = {
  workspaces: 'all',
  kinds: null,
  minBytes: 0,
  storageId: 'files',
};
const external = externalStorages.get('files')!;
const never = new AbortController().signal;
const work = () => runStorageTransfers(never);

const configure = async (enabled: boolean, rules = [everything]) => {
  const { version } = await readStorageSettings();
  expect(await saveStorageSettings({ enabled, rules, version }, null)).toBe(
    true
  );
};

/** Every object outside, without the marks that the servers leave there. */
const listOutside = async () => {
  const entries = await fs.readdir(outside, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(outside, path.join(entry.parentPath, entry.name))
    )
    .filter((name) => !name.startsWith('tsuzunowa-link'));
};

let seed: { workspaceId: string; userId: string; rootId: string };

const addFile = async (content = 'some content', mimeType = 'video/mp4') => {
  const { workspaceId, userId, rootId } = seed;
  const fileId = await createFileNode({
    workspaceId,
    userId,
    parentId: rootId,
    rootId,
    size: content.length,
    name: 'Secret client name.mp4',
    extension: '.mp4',
  });
  const version = generateId(IdType.Version);
  const key = `files/${workspaceId}/${fileId}_${version}.mp4`;
  await storage.upload(key, Buffer.from(content), mimeType);
  const row = await database
    .insertInto('uploads')
    .values({
      file_id: fileId,
      upload_id: generateId(IdType.Upload),
      workspace_id: workspaceId,
      root_id: rootId,
      mime_type: mimeType,
      size: content.length,
      path: key,
      version_id: version,
      created_at: new Date(),
      created_by: userId,
      uploaded_at: new Date(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const upload = () =>
    database
      .selectFrom('uploads')
      .selectAll()
      .where('file_id', '=', fileId)
      .executeTakeFirst();
  return {
    row,
    fileId,
    upload,
    read: async () => {
      const { stream } = await readStoredFile(
        (await upload())!,
        grantFileAccess('any')
      );
      return Buffer.concat(await stream.toArray()).toString();
    },
    transfer: () =>
      database
        .selectFrom('storage_transfers')
        .selectAll()
        .where('file_id', '=', fileId)
        .executeTakeFirstOrThrow(),
    onServer: () =>
      fs.access(path.join(place.directory, 'server', key)).then(
        () => true,
        () => false
      ),
  };
};

/** Lets everything that waits for a time come due. */
const letTimePass = async () => {
  await sql`UPDATE storage_transfers SET next_at = now(),
    lease_until = now() - interval '1 second'`.execute(database);
  await sql`UPDATE storage_deletions SET next_at = now(), delete_after = now()
    WHERE deleted_at IS NULL`.execute(database);
};

beforeAll(async () => {
  await migrate();
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const rootId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: user.id,
  });
  seed = { workspaceId: workspace.id, userId: user.id, rootId };
});
beforeEach(async () => {
  await fs.mkdir(outside, { recursive: true });
  await linkExternalStorage('files');
  await configure(true);
});
afterEach(async () => {
  vi.restoreAllMocks();
  disk.free = 0.5;
  await configure(false);
  await sql`TRUNCATE storage_links, storage_transfers, storage_deletions,
    uploads`.execute(database);
  await fs.rm(outside, { recursive: true, force: true });
});
afterAll(async () => {
  await fs.rm(place.directory, { recursive: true, force: true });
});

it('moves a file, keeps the copy for a while, then clears it away', async () => {
  const file = await addFile();
  await work();
  expect(await file.upload()).toMatchObject({
    storage_id: 'files',
    stored_size: '12',
  });
  expect(await file.read()).toBe('some content');
  const [name, ...others] = await listOutside();
  expect(others).toEqual([]);
  expect(name).toContain(file.fileId);
  expect(name).not.toContain('Secret');
  expect((await file.transfer()).status).toBe('done');

  await runDeletions();
  await runDeletions({ hurry: true });
  expect(await file.onServer()).toBe(true);
  await letTimePass();
  await runDeletions();
  expect(await file.onServer()).toBe(false);
  expect(await file.read()).toBe('some content');
});

it('makes room early when the disk is running out', async () => {
  const file = await addFile();
  await work();
  await sql`UPDATE storage_deletions
    SET created_at = now() - interval '11 minutes'`.execute(database);
  await makeRoom(never);
  expect(await file.onServer()).toBe(true);
  disk.free = 0.05;
  await makeRoom(never);
  expect(await file.onServer()).toBe(false);
});

it('asks new uploads to wait for room only while it moves files away', async () => {
  const reply = { header: () => reply, code: () => reply, send: () => reply };
  const waits = (method = 'POST') =>
    askToWaitForRoom(method, reply as never) !== null;
  disk.free = 0.05;
  await makeRoom(never);
  expect(waits()).toBe(true);
  // One that has begun goes on.
  expect(waits('PATCH')).toBe(false);
  await configure(false);
  await makeRoom(never);
  expect(waits()).toBe(false);
  await configure(true);
  await makeRoom(never);
  expect(waits()).toBe(true);
  disk.free = 0.5;
  await makeRoom(never);
  expect(waits()).toBe(false);
});

it('leaves files alone that no rule names, and those from before', async () => {
  await configure(false);
  const before = await addFile();
  await work();
  await configure(true, [{ ...everything, minBytes: 100 }]);
  const small = await addFile();
  await work();
  // A rule that comes later does not reach a file that was looked at.
  await configure(true);
  await work();
  for (const file of [before, small])
    expect((await file.upload())?.storage_id).toBe('primary');
  expect(await listOutside()).toEqual([]);
});

it('uses the first rule that fits, and personal workspaces only by name', () => {
  const file = (mime_type: string, size: number) => ({
    workspace_id: 'w1',
    mime_type,
    size,
  });
  const rules: StorageRule[] = [
    { ...everything, kinds: ['pdf'], storageId: 'primary' },
    { ...everything, workspaces: { except: ['w2'] }, minBytes: 50 },
  ];
  expect(decideStorage(rules, file('application/pdf', 99), false)).toBe(
    'primary'
  );
  expect(decideStorage(rules, file('image/png', 50), false)).toBe('files');
  expect(decideStorage(rules, file('image/png', 49), false)).toBe('primary');
  expect(decideStorage(rules, file('image/png', 50), true)).toBe('primary');
  expect(
    decideStorage(
      [{ ...everything, workspaces: { only: ['w1'] } }],
      file('image/png', 50),
      true
    )
  ).toBe('files');
});

it('starts over when it is cut off during the copy', async () => {
  const file = await addFile();
  // The first server hangs with a part of the file written.
  let wake = () => {};
  const put = vi.spyOn(external, 'put').mockImplementationOnce(async () => {
    const parts = path.join(outside, 'tsuzunowa-link/parts');
    await fs.mkdir(parts, { recursive: true });
    const key = (await file.transfer()).object_key;
    await fs.writeFile(path.join(parts, path.basename(key) + '.x'), 'so');
    await new Promise<void>((resolve) => (wake = resolve));
  });
  const first = work();
  await vi.waitFor(() => expect(put).toHaveBeenCalled());
  await vi.waitFor(async () =>
    expect(
      await fs.readdir(path.join(outside, 'tsuzunowa-link/parts'))
    ).toHaveLength(1)
  );
  expect(await file.read()).toBe('some content');
  expect(await listOutside()).toEqual([]);

  await letTimePass();
  await work();
  expect((await file.upload())?.storage_id).toBe('files');
  expect(await listOutside()).toHaveLength(1);
  expect(await fs.readdir(path.join(outside, 'tsuzunowa-link/parts'))).toEqual(
    []
  );

  // The first one wakes up and finds that the file is no longer its own.
  wake();
  await first;
  expect((await file.transfer()).status).toBe('done');
  expect(await file.read()).toBe('some content');
});

it('goes on from a checked copy, and does not send it again', async () => {
  const file = await addFile();
  // Cut off after the check: the change of the row is lost.
  await sql`CREATE FUNCTION cut_off() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'cut off'; END; $$`.execute(database);
  await sql`CREATE TRIGGER cut_off BEFORE UPDATE OF storage_id ON uploads
    FOR EACH ROW EXECUTE FUNCTION cut_off()`.execute(database);
  await work();
  expect(await file.transfer()).toMatchObject({
    status: 'copied',
    attempts: 1,
  });
  expect((await file.upload())?.storage_id).toBe('primary');
  expect(await file.read()).toBe('some content');
  const { rows } = await sql`SELECT 1 FROM storage_deletions`.execute(database);
  expect(rows).toEqual([]);

  await sql`DROP FUNCTION cut_off CASCADE`.execute(database);
  const put = vi.spyOn(external, 'put');
  await letTimePass();
  await work();
  expect(put).not.toHaveBeenCalled();
  expect((await file.upload())?.storage_id).toBe('files');
  // The last step is one transaction, so nothing is left to do after it.
  await letTimePass();
  await work();
  expect(put).not.toHaveBeenCalled();
});

it('does not trust a copy that differs, or a file of the wrong size', async () => {
  const file = await addFile();
  const put = external.put.bind(external);
  const { Readable } = await import('node:stream');
  vi.spyOn(external, 'put').mockImplementationOnce(
    async (key, data, size, signal) => {
      data.resume();
      await put(
        key,
        Readable.from([Buffer.from('SOME content')]),
        size,
        signal
      );
    }
  );
  await work();
  expect(await file.transfer()).toMatchObject({
    status: 'pending',
    last_error: 'CONTENT_MISMATCH',
  });
  expect((await file.upload())?.storage_id).toBe('primary');
  await letTimePass();
  await work();
  expect(await file.read()).toBe('some content');
  expect((await file.upload())?.storage_id).toBe('files');

  const wrong = await addFile();
  await sql`UPDATE uploads SET size = 5
    WHERE file_id = ${wrong.fileId}`.execute(database);
  await work();
  expect(await wrong.transfer()).toMatchObject({
    status: 'failed',
    last_error: 'SIZE_MISMATCH',
  });
  expect(await wrong.read()).toBe('some content');
});

it('repeats a deletion that was cut off before it was written down', async () => {
  const file = await addFile();
  await work();
  await letTimePass();
  await storage.delete(file.row.path);
  await runDeletions();
  const { rows } = await sql`SELECT 1 FROM storage_deletions
    WHERE deleted_at IS NULL`.execute(database);
  expect(rows).toEqual([]);
  expect(await file.read()).toBe('some content');
});

it('keeps the last copy when the one outside is gone', async () => {
  const file = await addFile();
  await work();
  await letTimePass();
  await external.remove((await file.upload())!.object_key!);
  await runDeletions();
  expect(await file.onServer()).toBe(true);
});

it('deletes outside only after a while, however the file was deleted', async () => {
  const [removed, cleaned] = [await addFile(), await addFile()];
  await work();
  vi.spyOn(jobService, 'addJob').mockResolvedValue();
  await deleteNodeFromMutation(
    { id: seed.workspaceId, user: { id: seed.userId } } as never,
    {
      nodeId: removed.fileId,
      rootId: seed.rootId,
      deletedAt: new Date().toISOString(),
    }
  );
  await cleanUpload(cleaned.row);
  await runDeletions();
  for (const file of [removed, cleaned]) {
    expect(await file.upload()).toBeUndefined();
    expect(await file.onServer()).toBe(false);
  }
  expect(await listOutside()).toHaveLength(2);
  await letTimePass();
  await runDeletions();
  expect(await listOutside()).toEqual([]);
});

it('drops the copy of a file that is deleted while it is being moved', async () => {
  const file = await addFile();
  const put = external.put.bind(external);
  vi.spyOn(external, 'put').mockImplementationOnce(async (...input) => {
    await put(...input);
    await cleanUpload(file.row);
  });
  await work();
  await letTimePass();
  await work();
  expect((await file.transfer()).status).toBe('cancelled');
  // Another server may still name it, if this one runs on a copy.
  await runDeletions();
  expect(await listOutside()).toHaveLength(1);
  await letTimePass();
  await runDeletions();
  expect(await listOutside()).toEqual([]);
});

it('waits for a storage that is not mounted, and does not call files gone', async () => {
  const moved = await addFile();
  await work();
  await letTimePass();
  const away = outside + '-away';
  await fs.rename(outside, away);
  // What is left is the empty directory that it was mounted on.
  await fs.mkdir(outside);
  const waiting = await addFile();
  await work();
  await runDeletions();

  await expect(moved.read()).rejects.toMatchObject({
    code: 'STORAGE_NOT_CONNECTED',
  });
  expect(await moved.onServer()).toBe(true);
  expect(await waiting.read()).toBe('some content');
  expect(await fs.readdir(outside)).toEqual([]);

  await fs.rmdir(outside);
  await fs.rename(away, outside);
  await letTimePass();
  await work();
  expect(await moved.read()).toBe('some content');
  expect((await waiting.upload())?.storage_id).toBe('files');
  await external.remove((await moved.upload())!.object_key!);
  await expect(moved.read()).rejects.toMatchObject({ code: 'ENOENT' });
});

it('registers nothing without a place for the proof', async () => {
  await sql`TRUNCATE storage_links`.execute(database);
  await fs.rm(outside, { recursive: true });
  await fs.mkdir(outside);
  const { transfer } = config.storage;
  const { identityDirectory } = transfer;
  transfer.identityDirectory = undefined;
  try {
    await expect(linkExternalStorage('files')).rejects.toMatchObject({
      code: 'NO_IDENTITY_DIRECTORY',
    });
    expect(await fs.readdir(outside)).toEqual([]);
  } finally {
    transfer.identityDirectory = identityDirectory;
  }
});

it('ties a storage to one server', async () => {
  await sql`TRUNCATE storage_links`.execute(database);
  await expect(linkExternalStorage('files')).rejects.toMatchObject({
    code: 'LINKED_TO_ANOTHER_SERVER',
  });
  await addFile();
  await work();
  expect(await listOutside()).toEqual([]);
});

it('goes on after being cut off while it raises the number', async () => {
  const link = () =>
    database.selectFrom('storage_links').selectAll().executeTakeFirstOrThrow();
  for (const method of ['create', 'remove'] as const) {
    const before = await link();
    vi.spyOn(external, method).mockImplementationOnce(async () => {
      throw new Error('cut off');
    });
    await expect(claimStorage('files')).rejects.toThrow('cut off');
    expect(await claimStorage('files')).toBe(before.link_id);
    expect(Number((await link()).number)).toBe(Number(before.number) + 1);
  }
  expect((await link()).stop_reason).toBeNull();
});

it('lets a server on a copy of the database read, but not write or delete', async () => {
  const [kept, deleted] = [await addFile(), await addFile()];
  await work();
  await cleanUpload(deleted.row);
  const waiting = await addFile();
  await (
    await import('@colanode/server/lib/storage/external/transfers')
  ).decideUploads();

  // The second server: its own modules, on a copy of the database.
  vi.resetModules();
  process.env.POSTGRES_URL = place.copy;
  const second = {
    ...(await import('@colanode/server/data/database')),
    ...(await import('@colanode/server/lib/storage/external/service')),
    ...(await import('@colanode/server/lib/storage/external/deletions')),
    ...(await import('@colanode/server/lib/storage/stored-files')),
  };
  process.env.POSTGRES_URL = place.main;
  expect(second.database).not.toBe(database);
  await second.migrate();
  for (const table of [
    'workspaces',
    'uploads',
    'storage_settings',
    'storage_links',
    'storage_transfers',
    'storage_deletions',
  ]) {
    const { rows } = await sql<{ data: string }>`
      SELECT coalesce(json_agg(t), '[]')::text AS data
      FROM ${sql.table(table)} t`.execute(database);
    await sql`TRUNCATE ${sql.table(table)} CASCADE`.execute(second.database);
    await sql`INSERT INTO ${sql.table(table)} OVERRIDING SYSTEM VALUE
      SELECT * FROM json_populate_recordset(
        NULL::${sql.table(table)}, ${rows[0]!.data}::json)`.execute(
      second.database
    );
  }

  // The first server only has to be alive for the copy to fall behind.
  expect(await claimStorage('files')).toBeTruthy();
  expect(await claimStorage('files')).toBeTruthy();
  await sql`UPDATE storage_deletions SET delete_after = now()`.execute(
    second.database
  );
  const before = await listOutside();
  expect(before).toHaveLength(2);
  await second.runStorageTransfers(never);
  await second.runDeletions();
  await second.runStorageTransfers(never);
  await second.runDeletions({ hurry: true });
  expect(await listOutside()).toEqual(before);
  const { rows } = await sql<{ stop_reason: string }>`
    SELECT stop_reason FROM storage_links`.execute(second.database);
  expect(rows).toEqual([{ stop_reason: 'NUMBER_IS_BEHIND' }]);
  // Nor does it let go of the last copy on a server's own disk.
  expect(await kept.onServer()).toBe(true);
  const { stream } = await second.readStoredFile(
    (await kept.upload())!,
    second.grantFileAccess('any')
  );
  expect(Buffer.concat(await stream.toArray()).toString()).toBe('some content');
  await second.database.destroy();

  // The first server is not disturbed.
  await work();
  expect((await waiting.upload())?.storage_id).toBe('files');
  expect(await claimStorage('files')).toBeTruthy();
});

it('stops one of two servers that start from the same number', async () => {
  const link = await database
    .selectFrom('storage_links')
    .selectAll()
    .executeTakeFirstOrThrow();
  await claimStorage('files');
  const ahead = await database
    .selectFrom('storage_links')
    .selectAll()
    .executeTakeFirstOrThrow();
  // The other server took the next number, but has not removed the old one.
  await external.create(
    `tsuzunowa-link/${link.link_id}/${Number(ahead.number) + 1}.json`,
    'another server'
  );
  expect(await claimStorage('files')).toBeNull();
  expect(
    await database
      .selectFrom('storage_links')
      .select('stop_reason')
      .executeTakeFirst()
  ).toEqual({ stop_reason: 'NUMBER_IS_TAKEN' });
});

it.each([
  ['the file', 'early', 'some content', 'bucket', null],
  ['a longer file', 'early', 'some content+', 'primary', 'SIZE_MISMATCH'],
  ['a longer file', 'at the end', 'some content+', 'primary', 'SIZE_MISMATCH'],
  ['a shorter file', 'at the end', 'some', 'primary', 'SIZE_MISMATCH'],
])(
  'checks the end of %s when a bucket answers %s',
  async (_, when, content, storageId, error) => {
    const s3 = await startFakeS3();
    externalStorages.set(
      'bucket',
      new ExternalS3Storage({
        type: 's3',
        endpoint: s3.endpoint,
        region: 'auto',
        accessKey: 'test',
        secretKey: 'test',
        bucket: 'attachments',
        forcePathStyle: true,
      })
    );
    const slow = vi.spyOn(storage, 'download').mockImplementation(async () => ({
      stream: Readable.from(
        (async function* () {
          yield Buffer.from(content.slice(0, 12));
          await setTimeout(200);
          if (content.length > 12) yield Buffer.from(content.slice(12));
        })()
      ),
    }));
    try {
      await linkExternalStorage('bucket');
      await configure(true, [{ ...everything, storageId: 'bucket' }]);
      const file = await addFile('some content');
      s3.faults.answerEarly = when === 'early';
      await work();
      expect(await file.transfer()).toMatchObject({ last_error: error });
      expect((await file.upload())?.storage_id).toBe(storageId);
    } finally {
      slow.mockRestore();
      externalStorages.delete('bucket');
      await s3.close();
    }
  }
);

it('moves to a bucket, and refuses one that replaces what it should keep', async () => {
  const s3 = await startFakeS3();
  const settings = {
    type: 's3' as const,
    endpoint: s3.endpoint,
    region: 'auto',
    accessKey: 'test',
    secretKey: 'test',
    bucket: 'attachments',
    forcePathStyle: true,
  };
  const { storage: storageConfig } = config;
  externalStorages.set('bucket', new ExternalS3Storage(settings));
  fileStorages.set('bucket', new S3Storage(settings, storageConfig.tus));
  try {
    s3.faults.ignoreIfNoneMatch = true;
    await expect(linkExternalStorage('bucket')).rejects.toMatchObject({
      code: 'NO_EXCLUSIVE_CREATE',
    });
    s3.faults.ignoreIfNoneMatch = false;
    expect([...s3.objects.keys()]).toEqual([]);
    await linkExternalStorage('bucket');
    await configure(true, [{ ...everything, storageId: 'bucket' }]);

    // Large enough to be sent in many parts.
    const content = 'a line of the file\n'.repeat(200_000);
    const file = await addFile(content);
    s3.faults.status = 400;
    await work();
    expect((await file.upload())?.storage_id).toBe('primary');
    expect(await file.read()).toBe(content);
    s3.faults.status = 0;
    await letTimePass();
    await work();
    expect(await file.upload()).toMatchObject({
      storage_id: 'bucket',
      stored_size: String(content.length),
    });
    expect(await file.read()).toBe(content);

    await cleanUpload(file.row);
    await letTimePass();
    await runDeletions();
    expect([...s3.objects.keys()].map((key) => key.split('/')[2])).toEqual([
      'tsuzunowa-link',
      'tsuzunowa-link',
    ]);
  } finally {
    externalStorages.delete('bucket');
    fileStorages.delete('bucket');
    await s3.close();
  }
});

it('starts nothing on a server without an external storage', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
  externalStorages.delete('files');
  try {
    const stop = startStorageTransfers();
    expect(vi.getTimerCount()).toBe(0);
    await stop();
  } finally {
    externalStorages.set('files', external);
    vi.useRealTimers();
  }
});

it('leaves the storages alone for a while after a start', async () => {
  const query = vi.spyOn(database, 'selectFrom');
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
  const stop = startStorageTransfers();
  // It only looks whether it should tell the others that it is there.
  query.mockClear();
  try {
    vi.advanceTimersByTime(3 * 60_000 - 1);
    expect(query).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(query).toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    await stop();
  }
});

it('leaves uploads alone while it is off, but finishes what was moved', async () => {
  const moved = await addFile();
  await work();
  await configure(false);
  const file = await addFile();
  await work();
  expect(await file.upload()).toMatchObject({
    storage_id: 'primary',
    storage_decided_at: null,
  });
  expect(await moved.read()).toBe('some content');
  await letTimePass();
  await runDeletions();
  expect(await moved.onServer()).toBe(false);
  expect(await file.onServer()).toBe(true);
});
