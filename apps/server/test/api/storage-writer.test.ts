import { promises as fs } from 'node:fs';
import path from 'node:path';

import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { startFakeS3 } from '../helpers/fake-s3';

/**
 * Two servers in one process: each has modules, a configuration, a database
 * and a disk of its own. They share the storages outside.
 */
const place = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  return {
    directory: mkdtempSync(tmpdir() + '/storage-writer-'),
    config: process.env.CONFIG!,
    url: process.env.POSTGRES_URL!,
  };
});
const outside = path.join(place.directory, 'outside');
const never = new AbortController().signal;
const databases: string[] = [];
let s3: Awaited<ReturnType<typeof startFakeS3>>;

// The locks have connections of their own, which nothing else can close.
const pools = new Set<pg.Pool>();
const connect = pg.Pool.prototype.connect;
pg.Pool.prototype.connect = function (this: pg.Pool, ...input: never[]) {
  pools.add(this);
  return connect.apply(this, input);
} as typeof connect;

const administer = async (statement: string) => {
  const client = new pg.Client({ connectionString: place.url });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
};
const createDatabase = async (name: string, template?: string) => {
  databases.push(name);
  await administer(
    `CREATE DATABASE "${name}"${template ? ` TEMPLATE "${template}"` : ''}`
  );
};

/** Copies the database and the files, as for a test server or a new machine. */
const copyServer = async (from: string, to: string) => {
  await createDatabase(to, from);
  await fs.cp(
    path.join(place.directory, `disk-${from}`),
    path.join(place.directory, `disk-${to}`),
    { recursive: true }
  );
};

/** Starts a server. The same names give the same server again. */
const startServer = async (
  database: string,
  identity: string | undefined = database
) => {
  const config = JSON.parse(await fs.readFile(place.config, 'utf8'));
  const at = (name: string) => path.join(place.directory, name);
  Object.assign(config.storage, {
    provider: { type: 'file', directory: at(`disk-${database}`) },
    external: [
      { id: 'files', provider: { type: 'file', directory: outside } },
      {
        id: 'bucket',
        provider: {
          type: 's3',
          endpoint: s3.endpoint,
          region: 'auto',
          accessKey: 'test',
          secretKey: 'test',
          bucket: 'attachments',
          forcePathStyle: true,
        },
      },
    ],
    transfer: { identityDirectory: at(`identity-${identity}`) },
  });
  await fs.writeFile(at('config.json'), JSON.stringify(config));
  const url = new URL(place.url);
  url.pathname = '/' + database;
  vi.stubEnv('CONFIG', at('config.json'));
  vi.stubEnv('POSTGRES_URL', url.toString());
  vi.resetModules();
  const server = {
    ...(await import('@colanode/server/data/database')),
    ...(await import('@colanode/server/lib/storage')),
    ...(await import('@colanode/server/lib/storage/external')),
    ...(await import('@colanode/server/lib/storage/external/deletions')),
    ...(await import('@colanode/server/lib/storage/external/link')),
    ...(await import('@colanode/server/lib/storage/external/service')),
    ...(await import('@colanode/server/lib/storage/external/settings')),
    ...(await import('@colanode/server/lib/storage/external/transfers')),
    ...(await import('@colanode/server/lib/storage/stored-files')),
    ...(await import('@colanode/server/lib/storage/upload-cleanup')),
    seed: await import('../helpers/seed'),
  };
  await server.migrate();
  const { database: db } = server;
  // Whatever would change something outside, the marks of a server included.
  const writes: string[] = [];
  for (const [id, external] of server.externalStorages)
    for (const method of ['put', 'create', 'remove'] as const) {
      const real = external[method].bind(external) as (
        ...input: unknown[]
      ) => never;
      vi.spyOn(external, method).mockImplementation((...input: unknown[]) => {
        writes.push(`${id} ${method} ${input[0]}`);
        return real(...input);
      });
    }

  const upload = (fileId: string) =>
    db
      .selectFrom('uploads')
      .selectAll()
      .where('file_id', '=', fileId)
      .executeTakeFirstOrThrow();
  return {
    ...server,
    writes,
    upload,
    link: () =>
      db.selectFrom('storage_links').selectAll().executeTakeFirstOrThrow(),
    read: async (fileId: string) => {
      const { stream } = await server.readStoredFile(await upload(fileId));
      return Buffer.concat(await stream.toArray()).toString();
    },
    addFile: async (content: string) => {
      const { core, user, rootId } = await owner(server);
      const { generateId, IdType } = core;
      const fileId = await server.seed.createFileNode({
        workspaceId: user.workspace_id,
        userId: user.id,
        parentId: rootId,
        rootId,
        size: content.length,
        name: 'film.mp4',
        extension: '.mp4',
      });
      const version = generateId(IdType.Version);
      const key = `files/${user.workspace_id}/${fileId}_${version}.mp4`;
      await server.storage.upload(key, Buffer.from(content), 'video/mp4');
      await db
        .insertInto('uploads')
        .values({
          file_id: fileId,
          upload_id: generateId(IdType.Upload),
          workspace_id: user.workspace_id,
          root_id: rootId,
          mime_type: 'video/mp4',
          size: content.length,
          path: key,
          version_id: version,
          created_at: new Date(),
          created_by: user.id,
          uploaded_at: new Date(),
        })
        .execute();
      return fileId;
    },
    /** Everything that waits for a time comes due. */
    letTimePass: async () => {
      await sql`UPDATE storage_transfers SET next_at = now(),
        lease_until = now() - interval '1 second'`.execute(db);
      await sql`UPDATE storage_deletions SET next_at = now(),
        delete_after = now() WHERE deleted_at IS NULL`.execute(db);
    },
    /** What an ordinary start does, for some minutes after its wait. */
    runForMinutes: async (minutes: number) => {
      const wait = setTimeout;
      vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
      const stop = server.startStorageTransfers();
      try {
        for (let half = 0; half < (3 + minutes) * 2; half++) {
          vi.advanceTimersByTime(30_000);
          // Real time, in which the rounds can get on with their work.
          await new Promise((resolve) => wait(resolve, half < 5 ? 0 : 150));
        }
      } finally {
        vi.useRealTimers();
        await stop();
      }
    },
    shutDown: async () => {
      for (const pool of pools) {
        if (pool.options.connectionString !== url.toString()) continue;
        pools.delete(pool);
        await pool.end();
      }
    },
  };
};
type Server = Awaited<ReturnType<typeof startServer>>;

const owner = async (server: Pick<Server, 'database' | 'seed'>) => {
  const { seed, database } = server;
  const core = await import('@colanode/core');
  let user = await database.selectFrom('users').selectAll().executeTakeFirst();
  if (!user) {
    const account = await seed.createAccount();
    const workspace = await seed.createWorkspace({ createdBy: account.id });
    const { id } = await seed.createUser({
      workspaceId: workspace.id,
      account,
      role: 'owner',
    });
    await seed.createSpaceNode({ workspaceId: workspace.id, userId: id });
    user = await database
      .selectFrom('users')
      .selectAll()
      .executeTakeFirstOrThrow();
  }
  const { id: rootId } = await database
    .selectFrom('nodes')
    .select('id')
    .where('type', '=', 'space')
    .executeTakeFirstOrThrow();
  return { core, user, rootId };
};

/** Every object outside with its content, the marks of a server included. */
const everythingOutside = async () => {
  const entries = await fs.readdir(outside, {
    recursive: true,
    withFileTypes: true,
  });
  const found: Record<string, string> = {};
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    found[path.relative(outside, file)] = await fs.readFile(file, 'utf8');
  }
  for (const [key, body] of s3.objects) found[key] = body.toString();
  return found;
};

/** A server with a moved file, one to be deleted outside and one to move. */
const prepare = async (name: string, storageId: string) => {
  await createDatabase(name);
  const server = await startServer(name);
  await server.linkExternalStorage(storageId);
  await server.saveStorageSettings(
    {
      enabled: true,
      version: 0,
      rules: [{ workspaces: 'all', kinds: null, minBytes: 0, storageId }],
    },
    null
  );
  const kept = await server.addFile('kept');
  const deleted = await server.addFile('deleted');
  await server.runStorageTransfers(never);
  await server.cleanUpload(await server.upload(deleted));
  const waiting = await server.addFile('waiting');
  await server.decideUploads();
  await server.letTimePass();
  expect((await server.upload(kept)).storage_id).toBe(storageId);
  return { server, kept, waiting };
};

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let count = 0;
const nextName = () => `storage_writer_${process.pid}_${++count}`;

beforeAll(async () => {
  s3 = await startFakeS3();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(outside, { recursive: true, force: true });
  s3.objects.clear();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await s3.close();
  for (const name of databases)
    await administer(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await fs.rm(place.directory, { recursive: true, force: true });
});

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
      await expect(next.confirmStorageWriter('files')).rejects.toThrow(
        'cut off'
      );
      expect(await next.claimStorage('files')).toBeNull();
      external[method] = real as never;
    }
  await next.confirmStorageWriter('files');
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

it('does not hand a storage to a database that has fallen behind', async () => {
  const name = nextName();
  const { server } = await prepare(name, 'files');
  await server.shutDown();
  await copyServer(name, `${name}_old`);
  const first = await startServer(name);
  await first.claimStorage('files');
  await first.claimStorage('files');
  const old = await startServer(`${name}_old`);
  await expect(old.confirmStorageWriter('files')).rejects.toMatchObject({
    code: 'NUMBER_IS_BEHIND',
  });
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
  await again.confirmStorageWriter('files');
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
