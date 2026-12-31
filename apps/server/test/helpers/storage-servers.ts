import { mkdtempSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, expect, vi } from 'vitest';

import { startFakeS3 } from './fake-s3';

/**
 * Several servers in one process, for one test file: each has modules, a configuration, a database
 * and a disk of its own. They share the storages outside.
 */
export const place = {
  directory: mkdtempSync(tmpdir() + '/storage-servers-'),
  config: process.env.CONFIG!,
  url: process.env.POSTGRES_URL!,
};
export const outside = path.join(place.directory, 'outside');
export const never = new AbortController().signal;
const databases: string[] = [];
export let s3: Awaited<ReturnType<typeof startFakeS3>>;

// The locks have connections of their own, which nothing else can close.
// With each pool, the connections that are not closed yet.
const pools = new Map<pg.Pool, Set<pg.PoolClient>>();
const connect = pg.Pool.prototype.connect;
pg.Pool.prototype.connect = function (this: pg.Pool, ...input: never[]) {
  if (!pools.has(this)) {
    const open = new Set<pg.PoolClient>();
    pools.set(this, open);
    this.on('connect', (client) => open.add(client));
    this.on('remove', (client) => open.delete(client));
  }
  return connect.apply(this, input);
} as typeof connect;

/** The real one, also while a test has the timers in its hands. */
const wait = setTimeout;
const until = async (what: string, done: () => boolean) => {
  const from = performance.now();
  while (!done()) {
    if (performance.now() - from > 50_000) throw new Error(`Not yet: ${what}`);
    await new Promise((resolve) => wait(resolve, 1));
  }
};

/**
 * `end` returns while the connections are still closing. One that is cut off
 * then, because its database is dropped, throws where nothing can catch it.
 */
const closePool = async (pool: pg.Pool) => {
  const open = pools.get(pool)!;
  if (!pool.ending) await pool.end();
  await until('all connections are closed', () => !open.size);
  pools.delete(pool);
};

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
export const copyServer = async (from: string, to: string) => {
  await createDatabase(to, from);
  await fs.cp(
    path.join(place.directory, `disk-${from}`),
    path.join(place.directory, `disk-${to}`),
    { recursive: true }
  );
};

/** Starts a server. The same names give the same server again. */
export const startServer = async (
  database: string,
  identity: string | undefined = database,
  accessKey = 'test'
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
          accessKey,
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
    ...(await import('@colanode/server/lib/storage/external/check')),
    ...(await import('@colanode/server/lib/storage/external/deletions')),
    ...(await import('@colanode/server/lib/storage/external/link')),
    ...(await import('@colanode/server/lib/storage/external/service')),
    ...(await import('@colanode/server/lib/storage/external/settings')),
    ...(await import('@colanode/server/lib/storage/external/transfers')),
    ...(await import('@colanode/server/lib/storage/stored-files')),
    ...(await import('@colanode/server/lib/storage/upload-cleanup')),
    seed: await import('./seed'),
  };
  await server.migrate();
  const { database: db } = server;
  // Whatever would change something outside, the marks of a server included.
  const writes: string[] = [];
  let underWay = 0;
  const track = async <T>(work: Promise<T>) => {
    underWay++;
    try {
      return await work;
    } finally {
      underWay--;
    }
  };
  for (const [id, external] of server.externalStorages) {
    for (const method of ['put', 'create', 'remove'] as const) {
      const real = external[method].bind(external) as (
        ...input: unknown[]
      ) => Promise<never>;
      vi.spyOn(external, method).mockImplementation((...input: unknown[]) => {
        writes.push(`${id} ${method} ${input[0]}`);
        return track(real(...input));
      });
    }
    for (const method of ['size', 'readText'] as const) {
      const real = external[method].bind(external) as (
        key: string
      ) => Promise<never>;
      external[method] = (key: string) => track(real(key));
    }
    const list = external.list.bind(external);
    external.list = async function* (prefix) {
      underWay++;
      try {
        yield* list(prefix);
      } finally {
        underWay--;
      }
    };
  }

  /**
   * Whether it is waiting for the database, a disk or a storage. Closing a file
   * goes by a name of its own, and can take long when the machine is busy.
   */
  const isBusy = () =>
    underWay > 0 ||
    process
      .getActiveResourcesInfo()
      .some((name) => name.startsWith('FSReq') || name === 'CloseReq') ||
    [...pools.keys()].some(
      (pool) =>
        pool.options.connectionString === url.toString() &&
        (pool.waitingCount > 0 || pool.idleCount < pool.totalCount)
    );
  /** Resolves once it has done all it can do before a timer goes off. */
  const settled = async () => {
    for (let still = 0; still < 3; still++) {
      await new Promise((resolve) => setImmediate(resolve));
      if (!isBusy()) continue;
      await until('the server has done its work', () => !isBusy());
      still = -1;
    }
  };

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
    settled,
    /** Checks the storage without the minutes of watching. */
    check: async (storageId: string) => {
      server.checkTimes.watchMs = 0;
      expect(await server.startStorageCheck(storageId)).toBe(true);
      await server.checksDone();
    },
    link: () =>
      db.selectFrom('storage_links').selectAll().executeTakeFirstOrThrow(),
    read: async (fileId: string) => {
      const { stream } = await server.readStoredFile(
        await upload(fileId),
        server.grantFileAccess('any')
      );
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
      vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
      const stop = server.startStorageTransfers();
      try {
        for (let half = 0; half < (3 + minutes) * 2; half++) {
          vi.advanceTimersByTime(30_000);
          await settled();
        }
      } finally {
        vi.useRealTimers();
        await stop();
      }
    },
    shutDown: async () => {
      await Promise.all(
        [...pools.keys()]
          .filter((pool) => pool.options.connectionString === url.toString())
          .map(closePool)
      );
    },
  };
};
export type Server = Awaited<ReturnType<typeof startServer>>;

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
export const everythingOutside = async () => {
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
export const prepare = async (name: string, storageId: string) => {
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

let count = 0;
export const nextName = () => `storage_servers_${process.pid}_${++count}`;

export const useServers = () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  beforeAll(async () => {
    s3 = await startFakeS3();
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fs.rm(outside, { recursive: true, force: true });
    s3.objects.clear();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    // Those of a test that failed on its way.
    await Promise.all([...pools.keys()].map(closePool));
    await s3.close();
    // Each one waits for the disk. Together they wait for much the same.
    await Promise.all(
      databases.map((name) =>
        administer(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
      )
    );
    await fs.rm(place.directory, { recursive: true, force: true });
  }, 300_000);
};
