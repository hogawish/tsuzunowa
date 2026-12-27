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

const dialect = nodeCreateDialect({ pool: new pg.Pool(postgresOptions) });

// File operations can wait for storage or a client stream. Keep their locks
// off the ordinary query pool so finalizing uploads cannot exhaust it.
const uploadLockPool = new pg.Pool({
  ...postgresOptions,
  allowExitOnIdle: true,
  max: 16,
  connectionTimeoutMillis: 3000,
});

// Migration leases do not compete with ordinary long-running file streams.
const migrationLockPool = new pg.Pool({
  ...postgresOptions,
  allowExitOnIdle: true,
  max: 4,
  connectionTimeoutMillis: 3000,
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
  try {
    await client.query('begin');
    const result = await client.query<{ locked: boolean }>(
      'select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as locked',
      [key]
    );
    return result.rows[0]?.locked ? { result: await work() } : null;
  } finally {
    try {
      await client.query('rollback');
      client.release();
    } catch {
      client.release(true);
    }
  }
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
  try {
    await client.query('begin');
    const result = await client.query<{ locked: boolean }>(
      'select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as locked',
      ['tsuzunowa:notion-migration:' + databaseId]
    );
    if (!result.rows[0]?.locked) return null;
    const assertLease = async () => {
      if (lost) throw new Error('migration-lock-lost');
      await client.query('select 1');
    };
    return { result: await work(assertLease) };
  } finally {
    client.removeListener('error', onError);
    try {
      await client.query('rollback');
      client.release();
    } catch {
      client.release(true);
    }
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
