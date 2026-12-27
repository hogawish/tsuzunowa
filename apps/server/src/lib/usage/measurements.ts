import { sql, type Kysely, type Transaction } from 'kysely';

import {
  secondsBetweenReadings,
  type ServerMeasurementPoints,
  type ServerMeasurements,
  serverMeasures,
  type UsageRange,
} from '@colanode/core';
import type { DatabaseSchema } from '@colanode/server/data/schema';

import type { ReadingRow } from './readings';
import {
  emptyReading,
  mergeReadings,
  readApplication,
  readDatabaseActivity,
  readDatabaseRights,
  readValkey,
} from './sources';

type Db = Kysely<DatabaseSchema>;
type Tx = Transaction<DatabaseSchema>;

const dayMs = 86_400_000;

const days: Record<UsageRange, number> = {
  '24h': 1,
  '7d': 7,
  '30d': 30,
  '1y': 365,
};

const counters = Object.keys(serverMeasures).filter(
  (id) => serverMeasures[id]!.counter
);

// Two processes that share a database both read all of it, so keeping both
// would double it. The first one stays for as long as it keeps reading.
export async function saveReadings(db: Db, rows: ReadingRow[]) {
  if (!rows.length) return;
  const near = sql`make_interval(secs => ${secondsBetweenReadings / 2})`;
  await sql`/* usage */
    INSERT INTO usage_readings (at, started_at, seconds, measured)
    SELECT r.at, r."startedAt", r.seconds, r.measured
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(
      at timestamptz, "startedAt" timestamptz, seconds float8, measured jsonb)
    WHERE NOT EXISTS (
      SELECT 1 FROM usage_readings o WHERE o.started_at <> r."startedAt"
        AND o.at > r.at - ${near} AND o.at < r.at + ${near}
    )
    ON CONFLICT DO NOTHING
  `.execute(db);
}

/**
 * One row for each number that was read. What a counter counted becomes a
 * rate, and weighs as many seconds as it was counted for.
 */
const valuesFrom = (from: ReturnType<typeof sql>) => sql`
  SELECT r.at, m.key AS measure,
    CASE WHEN m.key = ANY(${counters}) THEN m.value::float8 / r.seconds
      ELSE m.value::float8 END AS value,
    CASE WHEN m.key = ANY(${counters}) THEN r.seconds ELSE 1 END AS weight
  FROM usage_readings r CROSS JOIN LATERAL jsonb_each(r.measured) m
  WHERE r.at >= ${from} AND jsonb_typeof(m.value) = 'number'
`;

/**
 * Works out the hours and days again from their readings, starting a little
 * before the last one there is. Readings can arrive late.
 */
export async function rollUpMeasurements(db: Tx) {
  for (const width of [60, 1440]) {
    const start = sql`(
      SELECT coalesce(max(bucket) - interval '2 hours', '-infinity')
      FROM usage_measurements WHERE minutes = ${width})`;
    const seconds = sql.lit(width * 60);
    // The first bucket has to be read from its beginning.
    const from = sql`(SELECT CASE WHEN isfinite(s) THEN
        to_timestamp(floor(extract(epoch FROM s) / ${seconds}) * ${seconds})
      ELSE s END FROM ${start} AS start(s))`;
    await sql`/* usage */
      INSERT INTO usage_measurements
        (minutes, bucket, measure, average, weight, peak, peak_at)
      SELECT ${width}::smallint,
        to_timestamp(floor(extract(epoch FROM at) / ${seconds}) * ${seconds}) AS "start",
        measure, sum(value * weight) / sum(weight), sum(weight), max(value),
        (array_agg(at ORDER BY value DESC, at DESC))[1]
      FROM (${valuesFrom(from)}) v
      GROUP BY "start", measure
      ON CONFLICT (minutes, bucket, measure) DO UPDATE SET
        (average, weight, peak, peak_at) = (EXCLUDED.average,
          EXCLUDED.weight, EXCLUDED.peak, EXCLUDED.peak_at)
    `.execute(db);
  }
}

/** What there is now. A source that cannot be read has no limits. */
const readLimits = async (db: Db) => {
  const readings = await Promise.all([
    readApplication(),
    readValkey().catch(emptyReading),
    readDatabaseRights(db)
      .then((rights) => readDatabaseActivity(db, rights))
      .catch(emptyReading),
  ]);
  return mergeReadings(readings).limits;
};

export const readMeasurements = async (
  db: Db,
  range: UsageRange,
  now = new Date()
): Promise<ServerMeasurements> => {
  const from = new Date(now.getTime() - days[range] * dayMs).toISOString();
  const recent = new Date(now.getTime() - 10 * 60_000).toISOString();
  type Row = {
    measure: string;
    average: number;
    weight: number;
    peak: number;
    peakAt: Date;
    p95?: number;
    p95At?: Date;
  };
  // A year has a million readings. Its days give the same average, total and
  // highest reading, but a percentile cannot be worked out from them.
  const stats =
    range === '1y'
      ? sql<Row>`/* usage */
        SELECT measure, sum(average * weight) / sum(weight) AS "average",
          sum(weight) AS "weight", max(peak) AS "peak",
          (array_agg(peak_at ORDER BY peak DESC, peak_at DESC))[1] AS "peakAt"
        FROM usage_measurements
        WHERE minutes = 1440 AND bucket >= ${from}::timestamptz
        GROUP BY measure
      `
      : sql<Row>`/* usage */
        WITH period AS MATERIALIZED (${valuesFrom(sql`${from}::timestamptz`)}),
        stats AS (
          SELECT measure, sum(value * weight) / sum(weight) AS average,
            sum(weight) AS weight, max(value) AS peak,
            percentile_disc(0.95) WITHIN GROUP (ORDER BY value) AS p95
          FROM period GROUP BY measure
        )
        SELECT measure, s.average, s.weight, s.peak, s.p95,
          max(p.at) FILTER (WHERE p.value >= s.p95) AS "p95At",
          max(p.at) FILTER (WHERE p.value = s.peak) AS "peakAt"
        FROM stats s JOIN period p USING (measure)
        GROUP BY measure, s.average, s.weight, s.peak, s.p95
      `;
  const [limits, since, latest, found] = await Promise.all([
    readLimits(db),
    sql<{ measure: string; since: Date }>`/* usage */
      SELECT measure, min(bucket) AS "since" FROM usage_measurements
      WHERE minutes = 60 GROUP BY measure
    `.execute(db),
    sql<{ measure: string; value: number; at: Date }>`/* usage */
      SELECT DISTINCT ON (measure) measure, value, at
      FROM (${valuesFrom(sql`${recent}::timestamptz`)}) v
      ORDER BY measure, at DESC
    `.execute(db),
    stats.execute(db),
  ]);
  const by = <T extends { measure: string }>(rows: T[]) =>
    new Map(rows.map((row) => [row.measure, row]));
  const first = by(since.rows);
  const last = by(latest.rows);
  const rows = by(found.rows);
  return {
    range,
    from,
    to: now.toISOString(),
    measures: Object.entries(serverMeasures).map(([id, { counter, per }]) => {
      const row = rows.get(id);
      const shown = (value: number | undefined) =>
        value === undefined ? null : value / per;
      return {
        id,
        since: first.get(id)?.since.toISOString() ?? null,
        latest: shown(last.get(id)?.value),
        latestAt: last.get(id)?.at.toISOString() ?? null,
        average: shown(row?.average),
        total: row && counter ? row.average * row.weight : null,
        p95: shown(row?.p95),
        p95At: row?.p95At?.toISOString() ?? null,
        peak: shown(row?.peak),
        peakAt: row?.peakAt.toISOString() ?? null,
        limit: limits[id] ?? null,
      };
    }),
  };
};

export const readMeasurementPoints = async (
  db: Db,
  range: UsageRange,
  measure: string,
  now = new Date()
): Promise<ServerMeasurementPoints> => {
  const minutes = range === '1y' ? 1440 : 60;
  const width = minutes * 60_000;
  const last = Math.floor(now.getTime() / width) * width;
  const from = new Date(last + width - days[range] * dayMs).toISOString();
  const to = new Date(last + width).toISOString();
  const { rows } = await sql<{
    at: Date;
    average: number;
    peak: number;
    peakAt: Date;
  }>`/* usage */
    SELECT bucket AS "at", average, peak, peak_at AS "peakAt"
    FROM usage_measurements
    WHERE minutes = ${minutes} AND bucket >= ${from}::timestamptz
      AND bucket < ${to}::timestamptz AND measure = ${measure}
    ORDER BY bucket
  `.execute(db);
  const { per } = serverMeasures[measure]!;
  return {
    range,
    minutes,
    from,
    to,
    points: rows.map((row) => ({
      at: row.at.toISOString(),
      average: row.average / per,
      peak: row.peak / per,
      peakAt: row.peakAt.toISOString(),
    })),
  };
};
