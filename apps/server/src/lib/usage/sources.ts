import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { sql, type Kysely } from 'kysely';

import { redis } from '@colanode/server/data/redis';
import type { DatabaseSchema } from '@colanode/server/data/schema';

type Values = Record<string, number>;

/**
 * What one place says about itself. A value that cannot be read is left out,
 * never replaced by zero.
 */
export type Reading = {
  levels: Values;
  /** Counters that only grow. */
  counters: Values;
  limits: Values;
};

export const emptyReading = (): Reading => ({
  levels: {},
  counters: {},
  limits: {},
});

export const mergeReadings = (readings: Partial<Reading>[]): Reading => ({
  levels: Object.assign({}, ...readings.map((reading) => reading.levels)),
  counters: Object.assign({}, ...readings.map((reading) => reading.counters)),
  limits: Object.assign({}, ...readings.map((reading) => reading.limits)),
});

export const readText = (file: string) =>
  readFile(file, 'utf8').then(
    (value) => value,
    () => null
  );

const set = (values: Values, id: string, value: number | undefined) => {
  if (value !== undefined && Number.isFinite(value)) values[id] = value;
};

const containerFiles = {
  memory: '/sys/fs/cgroup/memory.current',
  memoryMax: '/sys/fs/cgroup/memory.max',
  memoryStat: '/sys/fs/cgroup/memory.stat',
  cpu: '/sys/fs/cgroup/cpu.stat',
  cpuMax: '/sys/fs/cgroup/cpu.max',
  disk: '/sys/fs/cgroup/io.stat',
  network: '/proc/net/dev',
} as const;
type ContainerFile = keyof typeof containerFiles;
const containerKeys = Object.keys(containerFiles) as ContainerFile[];

/**
 * What one container used, and its limits. Outside a container the root
 * control group has no `memory.current`, and the other files describe the
 * whole server, which is not what this is about.
 */
export const parseContainer = (
  prefix: 'app' | 'db',
  files: Partial<Record<ContainerFile, string | null>>,
  /** Whole disks as `major:minor`. Layers on top count the same data again. */
  disks: ReadonlySet<string>
): Reading => {
  const reading = emptyReading();
  if (!files.memory) return reading;
  const { levels, counters, limits } = reading;
  // Files that the kernel can drop at once are not memory in use. `docker
  // stats` leaves them out too.
  const cached = /^inactive_file (\d+)$/m.exec(files.memoryStat ?? '')?.[1];
  set(
    levels,
    prefix + '.memory',
    Math.max(0, Number(files.memory) - Number(cached ?? 0))
  );
  set(limits, prefix + '.memory', Number(files.memoryMax ?? NaN));
  const used = /^usage_usec (\d+)$/m.exec(files.cpu ?? '')?.[1];
  if (used) counters[prefix + '.cpu'] = Number(used);
  const [quota, period] = (files.cpuMax ?? '').trim().split(' ').map(Number);
  if (quota && period) set(limits, prefix + '.cpu', quota / period);
  // The file is empty until the container uses a disk.
  if (typeof files.disk === 'string' && disks.size) {
    let read = 0;
    let written = 0;
    for (const line of files.disk.split('\n')) {
      if (!disks.has(line.split(' ', 1)[0]!)) continue;
      read += Number(/ rbytes=(\d+)/.exec(line)?.[1] ?? 0);
      written += Number(/ wbytes=(\d+)/.exec(line)?.[1] ?? 0);
    }
    counters[prefix + '.disk.read'] = read;
    counters[prefix + '.disk.written'] = written;
  }
  if (files.network) {
    let received = 0;
    let sent = 0;
    for (const line of files.network.split('\n')) {
      const [name, values] = line.split(':');
      if (!values || name!.trim() === 'lo') continue;
      const fields = values.trim().split(/\s+/).map(Number);
      received += fields[0]!;
      sent += fields[8]!;
    }
    set(counters, prefix + '.received', received);
    set(counters, prefix + '.sent', sent);
  }
  return reading;
};

const listDisks = async (): Promise<ReadonlySet<string>> => {
  const root = '/sys/block';
  const names = await readdir(root).catch(() => []);
  const disks = await Promise.all(
    names.map((name) =>
      stat(path.join(root, name, 'device')).then(
        () => readText(path.join(root, name, 'dev')),
        () => null
      )
    )
  );
  return new Set(disks.flatMap((number) => number?.trim() || []));
};

export const readApplication = async (): Promise<Reading> => {
  const [disks, ...files] = await Promise.all([
    listDisks(),
    ...containerKeys.map((key) => readText(containerFiles[key])),
  ]);
  return parseContainer(
    'app',
    Object.fromEntries(containerKeys.map((key, index) => [key, files[index]])),
    disks
  );
};

/** What Valkey, or a server like it, says about itself. */
export const parseValkey = (info: string): Reading => {
  const number = (name: string) =>
    Number(new RegExp(`^${name}:([\\d.]+)\\s*$`, 'm').exec(info)?.[1] ?? NaN);
  const reading = emptyReading();
  set(reading.levels, 'valkey.memory', number('used_memory'));
  if (number('maxmemory') > 0)
    set(reading.limits, 'valkey.memory', number('maxmemory'));
  set(
    reading.counters,
    'valkey.cpu',
    Math.round((number('used_cpu_sys') + number('used_cpu_user')) * 1e6)
  );
  set(reading.counters, 'valkey.received', number('total_net_input_bytes'));
  set(reading.counters, 'valkey.sent', number('total_net_output_bytes'));
  return reading;
};

export const readValkey = async (): Promise<Reading> =>
  // A command would wait in a queue for as long as the connection is down.
  redis.isReady ? parseValkey(await redis.info()) : emptyReading();

type Db = Kysely<DatabaseSchema>;

/** What the account that the server uses may ask the database. */
export const readDatabaseRights = async (db: Db) => {
  const { rows } = await sql<{
    activity: boolean;
    files: boolean;
    wal: boolean;
  }>`/* usage */ SELECT
    pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS "activity",
    has_function_privilege('pg_read_file(text, boolean)', 'execute')
      AND has_function_privilege('pg_ls_dir(text)', 'execute')
      AND has_function_privilege('pg_stat_file(text, boolean)', 'execute')
      AS "files",
    has_function_privilege('pg_ls_waldir()', 'execute') AS "wal"
  `.execute(db);
  return rows[0]!;
};
export type DatabaseRights = Awaited<ReturnType<typeof readDatabaseRights>>;

export const readDatabaseActivity = async (
  db: Db,
  rights: DatabaseRights
): Promise<Reading> => {
  const reading = emptyReading();
  const { levels, counters, limits } = reading;
  // Without the right to see other sessions their count would be too low.
  const sessions = rights.activity
    ? sql`(SELECT count(*) FROM pg_stat_activity
          WHERE backend_type = 'client backend')::float8 AS "connections",
        (SELECT count(*) FROM pg_stat_activity
          WHERE backend_type = 'client backend' AND state = 'active'
            AND pid <> pg_backend_pid())::float8 AS "active",`
    : sql``;
  // PostgreSQL checks the right to call a function even in a branch that is
  // not taken, so the call is left out instead.
  const files = rights.files
    ? sql`(SELECT array_agg(trim(E'\n' FROM pg_read_file('/sys/block/' || name || '/dev', true)))
          FROM pg_ls_dir('/sys/block') AS name
          WHERE (pg_stat_file('/sys/block/' || name || '/device', true)).isdir
        ) AS "disks", ${sql.join(
          containerKeys.map(
            (key) =>
              sql`pg_read_file(${sql.lit(containerFiles[key])}, true) AS ${sql.ref(key)},`
          ),
          sql` `
        )}`
    : sql``;
  const { rows } = await sql<
    Record<'max' | 'transactions' | 'read' | 'hit', number> & {
      connections?: number;
      active?: number;
      disks?: string[] | null;
    } & Partial<Record<ContainerFile, string | null>>
  >`/* usage */ SELECT ${sessions} ${files}
      current_setting('max_connections')::float8 AS "max",
      (xact_commit + xact_rollback)::float8 AS "transactions",
      blks_read::float8 * current_setting('block_size')::float8 AS "read",
      blks_hit::float8 * current_setting('block_size')::float8 AS "hit"
    FROM pg_stat_database WHERE datname = current_database()
  `.execute(db);
  const row = rows[0];
  if (!row) return reading;
  set(levels, 'database.connections', row.connections);
  set(levels, 'database.active', row.active);
  limits['database.connections'] = row.max;
  counters['database.transactions'] = row.transactions;
  counters['database.read'] = row.read;
  counters['database.hit'] = row.hit;
  return mergeReadings([
    reading,
    parseContainer('db', row, new Set(row.disks ?? [])),
  ]);
};
