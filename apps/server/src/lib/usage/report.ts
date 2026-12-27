import { statfs } from 'node:fs/promises';

import { sql, type Kysely } from 'kysely';

import {
  AccountStatus,
  type UsageCapacity,
  type UsageLimit,
  type UsageOverview,
  type UsageRange,
  type UsageScopeName,
  type UsageSeries,
} from '@colanode/core';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import {
  createOperatorAccessReader,
  mapWithLimit,
} from '@colanode/server/lib/access-monitor/access';
import { config } from '@colanode/server/lib/config';
import { PRIMARY_STORAGE_ID } from '@colanode/server/lib/config/storage';

import { usageEnabled } from './collector';
import { checkLimit, type DailySample, measureGrowth } from './forecast';

type Db = Kysely<DatabaseSchema>;

const dayMs = 86_400_000;
const gb = 1024 ** 3;

const ranges: Record<UsageRange, { minutes: number; buckets: number }> = {
  '24h': { minutes: 60, buckets: 24 },
  '7d': { minutes: 60, buckets: 168 },
  '30d': { minutes: 1440, buckets: 30 },
  '1y': { minutes: 1440, buckets: 365 },
};

// Counts and byte sums stay well inside the exact range of a double.
const capacityColumns = sql`
  nodes::float8 AS "nodes", records::float8 AS "records",
  files::float8 AS "files", node_bytes::float8 AS "nodeBytes",
  document_bytes::float8 AS "documentBytes", file_bytes::float8 AS "fileBytes",
  history_bytes::float8 AS "historyBytes",
  moved_file_bytes::float8 AS "movedFileBytes"
`;

/** Space on the disk that holds attachments. Null for object storage. */
export const readDisk = async (): Promise<UsageOverview['storage']['disk']> => {
  const provider = config.storage.provider;
  if (provider.type !== 'file') return null;
  try {
    const stats = await statfs(provider.directory);
    if (stats.blocks <= 0) return null;
    return {
      totalBytes: stats.blocks * stats.bsize,
      freeBytes: stats.bavail * stats.bsize,
    };
  } catch {
    // The directory is created by the first upload.
    return null;
  }
};

/** Where the attachments are now. Undefined while all are on the server. */
const readAttachments = async (
  db: Db
): Promise<UsageOverview['attachments']> => {
  const { rows } = await sql<NonNullable<UsageOverview['attachments']>>`
    SELECT count(*) FILTER (WHERE here)::float8 AS "serverFiles",
      coalesce(sum(size) FILTER (WHERE here), 0)::float8 AS "serverBytes",
      count(*) FILTER (WHERE NOT here)::float8 AS "movedFiles",
      coalesce(sum(size) FILTER (WHERE NOT here), 0)::float8 AS "movedBytes",
      coalesce(sum(size) FILTER (WHERE NOT here AND EXISTS (
        SELECT 1 FROM storage_deletions d
        WHERE d.file_id = u.file_id AND d.deleted_at IS NULL
          AND d.storage_id = ${PRIMARY_STORAGE_ID}
      )), 0)::float8 AS "keptCopyBytes"
    FROM (SELECT file_id, size, storage_id = ${PRIMARY_STORAGE_ID} AS here
      FROM uploads WHERE uploaded_at IS NOT NULL) u
  `.execute(db);
  const found = rows[0]!;
  return found.movedFiles || config.storage.external.length ? found : undefined;
};

export const readUsageOverview = async (
  db: Db,
  now = new Date()
): Promise<UsageOverview> => {
  const monthAgo = new Date(now.getTime() - 30 * dayMs).toISOString();
  const [size, accounts, current, since, daily, traffic, disk, attachments] =
    await Promise.all([
      sql<{ bytes: number; indexBytes: number }>`
        SELECT pg_database_size(current_database())::float8 AS "bytes",
          coalesce((SELECT sum(pg_indexes_size(oid)) FROM pg_class
            WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace
          ), 0)::float8 AS "indexBytes"
      `.execute(db),
      db
        .selectFrom('accounts')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('status', '=', AccountStatus.Active)
        .executeTakeFirstOrThrow(),
      sql<UsageCapacity & { sampledAt: Date }>`
        SELECT sampled_at AS "sampledAt", ${capacityColumns}
        FROM usage_capacity
        WHERE minutes = 60 AND workspace_id = '' AND space_id = ''
        ORDER BY bucket DESC LIMIT 1
      `.execute(db),
      sql<{ since: Date | null }>`
        SELECT least(
          (SELECT min(bucket) FROM usage_capacity WHERE minutes = 1440),
          (SELECT min(bucket) FROM usage_traffic WHERE minutes = 1440)
        ) AS "since"
      `.execute(db),
      sql<DailySample>`
        SELECT sampled_at AS "at", file_bytes::float8 AS "attachmentBytes",
          moved_file_bytes::float8 AS "movedBytes",
          (node_bytes + document_bytes + history_bytes)::float8 AS "contentBytes"
        FROM usage_capacity
        WHERE minutes = 1440 AND workspace_id = '' AND space_id = ''
          AND sampled_at >= ${monthAgo}::timestamptz
        ORDER BY bucket
      `.execute(db),
      sql<{ first: Date | null; rxBytes: number; txBytes: number }>`
        SELECT min(bucket) AS "first",
          coalesce(sum(rx_bytes), 0)::float8 AS "rxBytes",
          coalesce(sum(tx_bytes), 0)::float8 AS "txBytes"
        FROM usage_traffic
        WHERE minutes = 60 AND workspace_id = '' AND space_id = ''
          AND bucket >= ${monthAgo}::timestamptz
      `.execute(db),
      readDisk(),
      readAttachments(db),
    ]);

  const database = size.rows[0]!;
  const latest = current.rows[0];
  const week = measureGrowth(daily.rows, 7, database.bytes);
  const month = measureGrowth(daily.rows, 30, database.bytes);
  const measured = [week, month].filter((growth) => growth !== null);
  const { warnPercent, criticalPercent, attachmentLimitGb, databaseLimitGb } =
    config.usage;
  const attachmentRates = measured.map((g) => g.attachmentBytesPerDay);
  const databaseRates = measured.map((g) => g.databaseBytesPerDay);
  const limits: UsageLimit[] = [];
  const add = (
    input: Pick<UsageLimit, 'id' | 'usedBytes' | 'limitBytes'>,
    rates: number[]
  ) =>
    limits.push(
      checkLimit(input, rates, { warnPercent, criticalPercent }, now)
    );
  if (disk)
    add(
      {
        id: 'disk',
        usedBytes: disk.totalBytes - disk.freeBytes,
        limitBytes: disk.totalBytes,
      },
      measured.map((g) => g.serverAttachmentBytesPerDay + g.databaseBytesPerDay)
    );
  if (attachmentLimitGb && latest)
    add(
      {
        id: 'attachments',
        usedBytes: latest.fileBytes,
        limitBytes: attachmentLimitGb * gb,
      },
      attachmentRates
    );
  if (databaseLimitGb)
    add(
      {
        id: 'database',
        usedBytes: database.bytes,
        limitBytes: databaseLimitGb * gb,
      },
      databaseRates
    );

  const total = traffic.rows[0]!;
  return {
    enabled: usageEnabled(),
    recordingSince: since.rows[0]?.since?.toISOString() ?? null,
    current: latest
      ? { ...latest, sampledAt: latest.sampledAt.toISOString() }
      : null,
    attachments,
    database,
    storage: { type: config.storage.provider.type, disk },
    activeAccounts: Number(accounts.count),
    recentTraffic: total.first
      ? {
          // The first hour is whole even while it is still being filled.
          days: Math.min(
            30,
            Math.max(1 / 24, (now.getTime() - total.first.getTime()) / dayMs)
          ),
          rxBytes: total.rxBytes,
          txBytes: total.txBytes,
        }
      : null,
    growth: { week, month },
    warnPercent,
    criticalPercent,
    limits,
    plans: config.usage.cloudPlans,
  };
};

const nameWorkspaces = async (
  db: Db,
  ids: string[]
): Promise<UsageScopeName[]> => {
  if (!ids.length) return [];
  const rows = await db
    .selectFrom('workspaces')
    .select(['id', 'name'])
    .where('id', 'in', ids)
    .execute();
  const names = new Map(rows.map((row) => [row.id, row.name]));
  return ids.map((id) => {
    const name = names.get(id);
    return name === undefined
      ? { id, name: null, deleted: true }
      : { id, name };
  });
};

/**
 * `accountId` is the operator who asks. Sizes and traffic cover every Space,
 * but a Space that they cannot open keeps its name to itself.
 */
export const readUsageSeries = async (
  db: Db,
  input: { range: UsageRange; workspaceId?: string; spaceId?: string },
  accountId: string,
  now = new Date()
): Promise<UsageSeries> => {
  const { minutes, buckets } = ranges[input.range];
  const width = minutes * 60_000;
  const last = Math.floor(now.getTime() / width) * width;
  const from = new Date(last - (buckets - 1) * width).toISOString();
  const to = new Date(last + width).toISOString();
  const workspaceId = input.workspaceId ?? '';
  const spaceId = input.spaceId ?? '';
  const window = sql`minutes = ${minutes}
    AND bucket >= ${from}::timestamptz AND bucket < ${to}::timestamptz`;
  const scope = sql`workspace_id = ${workspaceId} AND space_id = ${spaceId}`;
  // The rows one level below the scope: Workspaces, then Spaces.
  const below = workspaceId
    ? sql`workspace_id = ${workspaceId} AND space_id <> ''`
    : sql`workspace_id <> '' AND space_id = ''`;
  const child = workspaceId ? sql.ref('space_id') : sql.ref('workspace_id');

  const reader = workspaceId
    ? await createOperatorAccessReader(workspaceId, accountId)
    : null;
  const nameSpace = async (id: string): Promise<UsageScopeName> => {
    const item = await reader!.readItem(id, 'space');
    if (item.deleted || item.type !== 'space')
      return { id, name: null, deleted: true };
    return item.hidden
      ? { id, name: null, hidden: true }
      : { id, name: item.name };
  };

  const [
    [workspace],
    recorded,
    capacity,
    traffic,
    childCapacity,
    childTraffic,
  ] = await Promise.all([
    nameWorkspaces(db, workspaceId ? [workspaceId] : []),
    sql<{ at: Date }>`
        SELECT bucket AS "at" FROM usage_capacity
        WHERE ${window} AND workspace_id = '' AND space_id = ''
        UNION
        SELECT bucket FROM usage_traffic
        WHERE ${window} AND workspace_id = '' AND space_id = ''
        ORDER BY 1
      `.execute(db),
    sql<UsageCapacity & { at: Date }>`
        SELECT bucket AS "at", ${capacityColumns} FROM usage_capacity
        WHERE ${window} AND ${scope} ORDER BY bucket
      `.execute(db),
    sql<{ at: Date; rxBytes: number; txBytes: number }>`
        SELECT bucket AS "at", rx_bytes::float8 AS "rxBytes",
          tx_bytes::float8 AS "txBytes" FROM usage_traffic
        WHERE ${window} AND ${scope} ORDER BY bucket
      `.execute(db),
    input.spaceId
      ? { rows: [] }
      : sql<UsageCapacity & { id: string }>`
            SELECT ${child} AS "id", ${capacityColumns} FROM usage_capacity
            WHERE minutes = 60 AND ${below} AND bucket = (
              SELECT max(bucket) FROM usage_capacity
              WHERE minutes = 60 AND workspace_id = '' AND space_id = ''
            )
          `.execute(db),
    input.spaceId
      ? { rows: [] }
      : sql<{ id: string; rxBytes: number; txBytes: number }>`
            SELECT ${child} AS "id", sum(rx_bytes)::float8 AS "rxBytes",
              sum(tx_bytes)::float8 AS "txBytes" FROM usage_traffic
            WHERE ${window} AND ${below} GROUP BY 1
          `.execute(db),
  ]);

  const children = new Map<string, UsageSeries['children'][number]>();
  const entry = (id: string) => {
    const found = children.get(id);
    if (found) return found;
    const created: UsageSeries['children'][number] = {
      id,
      name: null,
      capacity: null,
      rxBytes: 0,
      txBytes: 0,
    };
    children.set(id, created);
    return created;
  };
  for (const { id, ...values } of childCapacity.rows)
    entry(id).capacity = values;
  for (const { id, ...values } of childTraffic.rows)
    Object.assign(entry(id), values);
  if (children.size) {
    // Names are looked up for display only. The history keeps identifiers.
    const ids = Array.from(children.keys());
    const found = workspaceId
      ? await mapWithLimit(ids, nameSpace)
      : await nameWorkspaces(db, ids);
    for (const name of found) Object.assign(entry(name.id), name);
  }

  const iso = <T extends { at: Date }>(row: T) => ({
    ...row,
    at: row.at.toISOString(),
  });
  return {
    range: input.range,
    minutes,
    from,
    to,
    workspace: workspace ?? null,
    space: spaceId ? await nameSpace(spaceId) : null,
    recorded: recorded.rows.map((row) => row.at.toISOString()),
    capacity: capacity.rows.map(iso),
    traffic: traffic.rows.map(iso),
    children: Array.from(children.values()),
  };
};
