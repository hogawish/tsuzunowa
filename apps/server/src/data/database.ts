import {
  DeleteResult,
  InsertResult,
  Kysely,
  Migration,
  Migrator,
  UpdateResult,
} from 'kysely';
import pg from 'pg';

import { databaseMigrations } from '@colanode/server/data/migrations';
import { DatabaseSchema } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import { createLogger } from '@colanode/server/lib/logger';
import { nodeCreateDialect } from '@colanode/server/lib/node-create-timing';
import { usageEnabled } from '@colanode/server/lib/usage/collector';
import { queryCounter } from '@colanode/server/lib/usage/readings';

const logger = createLogger('server:database');

pg.types.setTypeParser(pg.types.builtins.NUMERIC, (val) => {
  return parseFloat(val);
});

pg.types.setTypeParser(pg.types.builtins.INT4, (val) => {
  return parseInt(val);
});

const postgresOptions = {
  connectionString: config.postgres.url,
  ssl:
    config.postgres.ssl &&
    Object.values(config.postgres.ssl).some((value) => value)
      ? config.postgres.ssl
      : undefined,
};

/**
 * A connection can be lost at any time, such as when the database restarts. An
 * error that nobody listens for would then stop the whole server. The pool only
 * listens on connections that are idle, so each one gets a listener of its own.
 * Work that was using the connection fails, and the next one opens a new one.
 */
const createPool = (options: pg.PoolConfig) => {
  const pool = new pg.Pool(options);
  pool.on('connect', (client) => {
    let lost = false;
    client.on('error', (error: Error & { code?: string }) => {
      if (lost) return;
      lost = true;
      // Not the error itself, which carries the whole connection.
      logger.warn(
        { code: error.code, reason: error.message },
        'A connection to the database was lost'
      );
    });
  });
  pool.on('error', () => undefined);
  return pool;
};

const dialect = nodeCreateDialect({ pool: createPool(postgresOptions) });

// File operations can wait for storage or a client stream. Keep their locks
// off the ordinary query pool so finalizing uploads cannot exhaust it.
const uploadLockPool = createPool({
  ...postgresOptions,
  allowExitOnIdle: true,
  max: 16,
  connectionTimeoutMillis: 3000,
});

// Migration leases do not compete with ordinary long-running file streams.
const migrationLockPool = createPool({
  ...postgresOptions,
  allowExitOnIdle: true,
  max: 4,
  connectionTimeoutMillis: 3000,
});

/** What this server is working on. */
const lockedHere = new Set<string>();

/**
 * Does the work while one connection holds a lock. Null when it is taken.
 *
 * The database lets go of the lock when that connection is lost. The work goes
 * on for a while, and no other starts here until it has ended. But a server
 * beside this one may have started. So the work only counts as done if the
 * transaction that took the lock was still there at the end.
 */
const workWithLock = async <T>(
  client: pg.PoolClient,
  key: string,
  lockLost: () => Error,
  work: () => Promise<T>
): Promise<{ result: T } | null> => {
  let done: { result: T } | null = null;
  let kept = true;
  try {
    await client.query('begin');
    const { rows } = await client.query<{ locked: boolean }>(
      'select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as locked',
      [key]
    );
    if (rows[0]?.locked && !lockedHere.has(key)) {
      lockedHere.add(key);
      try {
        done = { result: await work() };
      } finally {
        lockedHere.delete(key);
      }
    }
  } finally {
    try {
      await client.query('rollback');
      client.release();
    } catch {
      kept = false;
      client.release(true);
    }
  }
  if (done && !kept) throw lockLost();
  return done;
};

const storageLockLost = () =>
  Object.assign(new Error('The connection that held the lock was lost.'), {
    code: 'LOCK_LOST',
  });

const withStorageLock = async <T>(key: string, work: () => Promise<T>) => {
  let client: pg.PoolClient;
  try {
    client = await uploadLockPool.connect();
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('timeout exceeded when trying to connect')
    )
      return null;
    throw error;
  }
  return workWithLock(client, key, storageLockLost, work);
};

export const withUploadFileLock = <T>(fileId: string, work: () => Promise<T>) =>
  withStorageLock('tsuzunowa:upload:' + fileId, work);

export const withStorageLinkLock = <T>(
  storageId: string,
  work: () => Promise<T>
) => withStorageLock('tsuzunowa:storage-link:' + storageId, work);

export const database = new Kysely<DatabaseSchema>({
  dialect,
  log: usageEnabled() ? queryCounter.record : undefined,
});

// Upstream reads can wait for a long time. Stop a migration if the connection
// holding its database lock is lost before it writes through the normal pool.
export const withMigrationLock = async <T>(
  databaseId: string,
  work: (assertLease: () => Promise<void>) => Promise<T>
) => {
  const client = await migrationLockPool.connect();
  let lost = false;
  const onError = () => {
    lost = true;
  };
  client.on('error', onError);
  const lockLost = () => new Error('migration-lock-lost');
  const assertLease = async () => {
    if (lost) throw lockLost();
    await client.query('select 1');
  };
  try {
    return await workWithLock(
      client,
      'tsuzunowa:notion-migration:' + databaseId,
      lockLost,
      () => work(assertLease)
    );
  } finally {
    client.removeListener('error', onError);
  }
};

export const migrate = async () => {
  const migrator = new Migrator({
    db: database,
    provider: {
      getMigrations(): Promise<Record<string, Migration>> {
        return Promise.resolve(databaseMigrations);
      },
    },
  });

  const result = await migrator.migrateToLatest();
  if (result.error) {
    logger.error(result.error, 'Migration failed');
  }

  if (result.results && result.results.length > 0) {
    for (const r of result.results) {
      logger.info(
        {
          direction: r.direction,
          name: r.migrationName,
          status: r.status,
        },
        'Migration result'
      );
    }
  }
};

export const hasInsertChanges = (result: InsertResult[]): boolean => {
  if (result.length === 0) {
    return false;
  }

  return result.some(
    (r) => r.numInsertedOrUpdatedRows && r.numInsertedOrUpdatedRows > 0n
  );
};

export const hasUpdateChanges = (result: UpdateResult[]): boolean => {
  if (result.length === 0) {
    return false;
  }

  return result.some((r) => r.numUpdatedRows && r.numUpdatedRows > 0n);
};

export const hasDeleteChanges = (result: DeleteResult[]): boolean => {
  return result.some((r) => r.numDeletedRows && r.numDeletedRows > 0n);
};
