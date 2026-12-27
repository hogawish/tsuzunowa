import { sql, type Kysely } from 'kysely';

import {
  type MeasurePlace,
  secondsBetweenReadings,
  serverMeasures,
} from '@colanode/core';
import type { DatabaseSchema } from '@colanode/server/data/schema';

import type { ReadingRow } from './readings';

type Db = Kysely<DatabaseSchema>;
type Cell = string | number | null;

const header = [
  'Time',
  'Time (UTC)',
  'Counted in',
  'Measure',
  'Value',
  'Unit',
  'Kind',
  'Seconds',
  'Server started (UTC)',
  'Workspace ID',
  'Space ID',
  'Note',
];
const reading = 'Reading';
const counted = 'Counted in these seconds';

const places: Record<MeasurePlace, string> = {
  people: 'Connections that the application accepted',
  appContainer: 'Application container',
  databaseContainer: 'Database container',
  valkey: 'Valkey',
  database: 'PostgreSQL',
  application: 'Application',
  storage: 'Storage',
};

// Every text here is written by the server, without commas, quotes or names.
const line = (cells: Cell[]) =>
  cells.map((cell) => cell ?? '').join(',') + '\r\n';
const label = (text: string) => text.replaceAll(',', '');

/** A form with its offset, and one that a spreadsheet reads as a time. */
const times = (ms: number) => {
  const at = new Date(ms).toISOString();
  return [at, plain(at)];
};
const plain = (at: string) => at.slice(0, -1).replace('T', ' ');

const readingRows = 500;
const scopeRows = 5000;

const contentMeasures = [
  ['nodes', 'Items', 'count'],
  ['records', 'Items that are database rows', 'count'],
  ['nodeBytes', 'Fields', 'bytes'],
  ['documentBytes', 'Text', 'bytes'],
  ['historyBytes', 'History', 'bytes'],
  ['files', 'Attachments', 'count'],
  ['fileBytes', 'Attachments', 'bytes'],
  ['movedFileBytes', 'Attachments in external storage', 'bytes'],
] as const;
type Content = Record<(typeof contentMeasures)[number][0], number>;

/**
 * Everything that was recorded in a period, as it was read. A little at a
 * time, so that a long period neither fills the memory nor holds the database.
 *
 * Each row is about the seconds that end at its time. Together the rows of the
 * readings cover the whole period: a time without readings has a row that says
 * so, and never a number.
 */
export async function* rawCsv(db: Db, from: Date, to: Date, now = new Date()) {
  // Spreadsheets need the mark to read the text as Unicode.
  yield '\uFEFF' + line(header);

  const start = from.toISOString();
  const end = new Date(Math.min(to.getTime(), now.getTime()));
  const gap = (after: number, before: number) => {
    const seconds = (before - after) / 1000;
    return seconds < secondsBetweenReadings * 1.5
      ? ''
      : line([
          ...times(before),
          null,
          'All readings',
          null,
          null,
          null,
          seconds,
          null,
          null,
          null,
          'No record',
        ]);
  };
  let covered = from.getTime();
  let key = { at: from, startedAt: new Date(0) };
  while (true) {
    const { rows } = await sql<
      { at: Date; startedAt: Date } & Omit<ReadingRow, 'at' | 'startedAt'>
    >`/* usage */
      SELECT at, started_at AS "startedAt", seconds, measured
      FROM usage_readings
      WHERE (at, started_at) > (${key.at.toISOString()}::timestamptz,
          ${key.startedAt.toISOString()}::timestamptz)
        AND at < ${end.toISOString()}::timestamptz
      ORDER BY at, started_at LIMIT ${readingRows}
    `.execute(db);
    let text = '';
    for (const { at, startedAt, seconds, measured } of rows) {
      const ms = at.getTime();
      const span = seconds ?? secondsBetweenReadings;
      text += gap(covered, ms - span * 1000);
      covered = Math.max(covered, ms);
      const time = times(ms);
      const started = plain(startedAt.toISOString());
      // The order of the page, whatever the order in the row.
      for (const [id, measure] of Object.entries(serverMeasures)) {
        if (!(id in measured)) continue;
        const value = measured[id]!;
        const known = typeof value === 'number';
        text += line([
          ...time,
          places[measure.place],
          label(measure.label),
          known ? value : null,
          measure.unit,
          measure.counter ? counted : reading,
          measure.counter ? seconds : null,
          started,
          null,
          null,
          known
            ? null
            : value === null
              ? 'Not measured'
              : 'Counting started again here',
        ]);
      }
    }
    if (text) yield text;
    if (rows.length < readingRows) break;
    key = rows.at(-1)!;
  }
  if (end.getTime() > covered) {
    const rest = gap(covered, end.getTime());
    if (rest) yield rest;
  }

  // Traffic of content is counted by the minute, and only where there was any.
  let scope = { at: new Date(0), workspaceId: '', spaceId: '' };
  while (true) {
    const { rows } = await sql<
      typeof scope & { rx: number; tx: number }
    >`/* usage */
      SELECT bucket AS "at", workspace_id AS "workspaceId",
        space_id AS "spaceId", rx_bytes::float8 AS "rx", tx_bytes::float8 AS "tx"
      FROM usage_traffic
      WHERE minutes = 1 AND bucket >= ${start}::timestamptz
        AND bucket <= ${end.toISOString()}::timestamptz - interval '1 minute'
        AND (bucket, workspace_id, space_id) > (${scope.at.toISOString()}::timestamptz,
          ${scope.workspaceId}, ${scope.spaceId})
      ORDER BY bucket, workspace_id, space_id LIMIT ${scopeRows}
    `.execute(db);
    let text = '';
    for (const { at, workspaceId, spaceId, rx, tx } of rows) {
      const time = times(at.getTime() + 60_000);
      for (const [name, value] of [
        ['Content received', rx],
        ['Content sent', tx],
      ] as const)
        text += line([
          ...time,
          places.application,
          name,
          value,
          'bytes',
          counted,
          60,
          null,
          workspaceId,
          spaceId,
          null,
        ]);
    }
    if (text) yield text;
    if (rows.length < scopeRows) break;
    scope = rows.at(-1)!;
  }

  scope = { at: new Date(0), workspaceId: '', spaceId: '' };
  while (true) {
    const { rows } = await sql<
      typeof scope & Content & { sampledAt: Date }
    >`/* usage */
      SELECT bucket AS "at", workspace_id AS "workspaceId",
        space_id AS "spaceId", sampled_at AS "sampledAt",
        nodes::float8 AS "nodes", records::float8 AS "records",
        node_bytes::float8 AS "nodeBytes",
        document_bytes::float8 AS "documentBytes",
        history_bytes::float8 AS "historyBytes", files::float8 AS "files",
        file_bytes::float8 AS "fileBytes",
        moved_file_bytes::float8 AS "movedFileBytes"
      FROM usage_capacity
      WHERE minutes = 60 AND sampled_at >= ${start}::timestamptz
        AND bucket >= ${start}::timestamptz - interval '1 hour'
        AND sampled_at < ${end.toISOString()}::timestamptz
        AND (bucket, workspace_id, space_id) > (${scope.at.toISOString()}::timestamptz,
          ${scope.workspaceId}, ${scope.spaceId})
      ORDER BY bucket, workspace_id, space_id LIMIT ${scopeRows}
    `.execute(db);
    let text = '';
    for (const row of rows) {
      const time = times(row.sampledAt.getTime());
      for (const [id, name, unit] of contentMeasures)
        text += line([
          ...time,
          'Database rows',
          name,
          row[id],
          unit,
          reading,
          null,
          null,
          row.workspaceId,
          row.spaceId,
          null,
        ]);
    }
    if (text) yield text;
    if (rows.length < scopeRows) break;
    scope = rows.at(-1)!;
  }
}
