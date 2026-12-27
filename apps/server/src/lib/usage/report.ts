import { sql, type Kysely } from 'kysely';

import {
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

import { usageEnabled } from './collector';
import { checkLimit } from './limits';
import { describeForOlderApps } from './older-apps';
import { readDatabaseRights } from './sources';
import { readDisks, readStorageUse } from './storage-use';

type Db = Kysely<DatabaseSchema>;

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

export const readUsageOverview = async (db: Db): Promise<UsageOverview> => {
  const [storage, room, current, since] = await Promise.all([
    readDatabaseRights(db).then((rights) => readStorageUse(db, rights)),
    readDisks(db),
    sql<UsageCapacity & { sampledAt: Date }>`
        SELECT sampled_at AS "sampledAt", ${capacityColumns}
        FROM usage_capacity
        WHERE minutes = 60 AND workspace_id = '' AND space_id = ''
        ORDER BY bucket DESC LIMIT 1
      `.execute(db),
    sql<{ since: Date | null }>`
        SELECT least(
          (SELECT sampled_at FROM usage_capacity WHERE minutes = 60
            ORDER BY bucket LIMIT 1),
          (SELECT min(bucket) FROM usage_traffic WHERE minutes = 1),
          (SELECT min(at) FROM usage_readings)
        ) AS "since"
      `.execute(db),
  ]);
  const latest = current.rows[0];
  const { attachmentLimitGb, databaseLimitGb } = config.usage;
  const chosenLimits: UsageLimit[] = [];
  if (attachmentLimitGb)
    chosenLimits.push(
      checkLimit(
        'attachments',
        storage.attachments.bytes + (storage.external?.bytes ?? 0),
        attachmentLimitGb * gb
      )
    );
  if (databaseLimitGb)
    chosenLimits.push(
      checkLimit('database', storage.database.bytes, databaseLimitGb * gb)
    );
  return {
    ...(await describeForOlderApps(storage, chosenLimits)),
    enabled: usageEnabled(),
    recordingSince: since.rows[0]?.since?.toISOString() ?? null,
    current: latest
      ? { ...latest, sampledAt: latest.sampledAt.toISOString() }
      : null,
    ...room,
    chosenLimits,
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
