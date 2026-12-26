import { sql, type Kysely, type Transaction } from 'kysely';

import type { DatabaseSchema } from '@colanode/server/data/schema';
import { readCapacity, type CapacityRow } from './capacity';
import type { TrafficRow } from './collector';

type Tx = Transaction<DatabaseSchema>;

// Each resolution is a complete series. Group first: a flush can cross
// a minute boundary and multiple processes may contribute to one bucket.
export async function saveTraffic(db: Tx, rows: TrafficRow[]) {
  if (!rows.length) return;
  await sql`
    INSERT INTO usage_traffic (minutes,bucket,workspace_id,space_id,rx_bytes,tx_bytes)
    SELECT width, to_timestamp((minute / width) * width * 60),
      "workspaceId","spaceId",sum(rx),sum(tx)
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      AS t(minute bigint,"workspaceId" text,"spaceId" text,rx bigint,tx bigint)
    CROSS JOIN (VALUES (1),(5),(60),(1440)) AS intervals(width)
    GROUP BY 1,2,3,4 ORDER BY 1,2,3,4
    ON CONFLICT (minutes,bucket,workspace_id,space_id) DO UPDATE
    SET rx_bytes=usage_traffic.rx_bytes+EXCLUDED.rx_bytes,
        tx_bytes=usage_traffic.tx_bytes+EXCLUDED.tx_bytes
  `.execute(db);
}

// Capacity is a gauge. The daily value is the last sample for each scope.
export async function saveCapacity(db: Tx, rows: CapacityRow[], at: Date) {
  for (let i = 0; i < rows.length; i += 1000) {
    await sql`
      INSERT INTO usage_capacity
        (minutes,bucket,workspace_id,space_id,sampled_at,nodes,records,node_bytes,
         document_bytes,files,file_bytes,history_bytes,moved_file_bytes)
      SELECT width,to_timestamp(floor(${at.getTime()}::numeric / (60000 * width))*width*60),
        "workspaceId","spaceId",${at.toISOString()}::timestamptz,nodes,records,"nodeBytes",
        "documentBytes",files,"fileBytes","historyBytes","movedFileBytes"
      FROM jsonb_to_recordset(${JSON.stringify(rows.slice(i, i + 1000))}::jsonb)
        AS t("workspaceId" text,"spaceId" text,nodes bigint,records bigint,"nodeBytes" bigint,
             "documentBytes" bigint,files bigint,"fileBytes" bigint,"historyBytes" bigint,
             "movedFileBytes" bigint)
      CROSS JOIN (VALUES (60),(1440)) AS intervals(width)
      ON CONFLICT (minutes,bucket,workspace_id,space_id) DO UPDATE
      SET (sampled_at,nodes,records,node_bytes,document_bytes,files,file_bytes,history_bytes,
           moved_file_bytes)=
          (EXCLUDED.sampled_at,EXCLUDED.nodes,EXCLUDED.records,EXCLUDED.node_bytes,
           EXCLUDED.document_bytes,EXCLUDED.files,EXCLUDED.file_bytes,EXCLUDED.history_bytes,
           EXCLUDED.moved_file_bytes)
      WHERE usage_capacity.sampled_at < EXCLUDED.sampled_at
    `.execute(db);
  }
}

const retention = [
  [1, 1],
  [5, 7],
  [60, 90],
  [1440, 730],
] as const;

export async function expireUsage(db: Tx, at: Date) {
  for (const table of ['usage_traffic', 'usage_capacity'] as const) {
    for (const [minutes, days] of retention) {
      if (table === 'usage_capacity' && minutes < 60) continue;
      const cutoff = new Date(at.getTime() - days * 86400000).toISOString();
      const name = sql.table(table);
      await sql`
        DELETE FROM ${name} WHERE ctid IN (
          SELECT ctid FROM ${name}
          WHERE minutes=${minutes} AND bucket < ${cutoff}::timestamptz
          ORDER BY bucket LIMIT 20000
        )
      `.execute(db);
    }
  }
}

export async function maintainUsage(
  db: Kysely<DatabaseSchema>,
  at: Date,
  enabled: boolean
) {
  // Keep expiry independent from any failure of the more expensive scan.
  await db.transaction().execute(async (trx) => {
    await sql`SET LOCAL statement_timeout='5s'`.execute(trx);
    const lock = await sql<{
      ok: boolean;
    }>`SELECT pg_try_advisory_xact_lock(743128,1) AS ok`.execute(trx);
    if (lock.rows[0]?.ok) await expireUsage(trx, at);
  });
  if (!enabled) return;
  await db.transaction().execute(async (trx) => {
    await sql`SET LOCAL statement_timeout='30s'`.execute(trx);
    const lock = await sql<{
      ok: boolean;
    }>`SELECT pg_try_advisory_xact_lock(743128,2) AS ok`.execute(trx);
    if (!lock.rows[0]?.ok) return;
    const hour = new Date(
      Math.floor(at.getTime() / 3600000) * 3600000
    ).toISOString();
    const sampled =
      await sql`SELECT 1 FROM usage_capacity WHERE minutes=60 AND bucket=${hour}::timestamptz AND workspace_id='' AND space_id=''`.execute(
        trx
      );
    if (!sampled.rows.length)
      await saveCapacity(trx, await readCapacity(trx), at);
  });
}
