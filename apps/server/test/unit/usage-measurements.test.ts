import { sql, type Transaction } from 'kysely';
import { expect, it } from 'vitest';

import { type ServerMeasurements, serverMeasures } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import {
  expireUsage,
  saveCapacity,
  saveTraffic,
} from '@colanode/server/lib/usage/history';
import {
  readMeasurementPoints,
  readMeasurements,
  rollUpMeasurements,
  saveReadings,
} from '@colanode/server/lib/usage/measurements';
import { rawCsv } from '@colanode/server/lib/usage/raw-csv';
import type { ReadingRow } from '@colanode/server/lib/usage/readings';

const inScratch = (work: (trx: Transaction<DatabaseSchema>) => Promise<void>) =>
  database.transaction().execute(async (trx) => {
    for (const name of [
      'usage_traffic',
      'usage_capacity',
      'usage_readings',
      'usage_measurements',
    ])
      await sql`CREATE TEMP TABLE ${sql.id(name)}
        (LIKE ${sql.id('public', name)} INCLUDING ALL) ON COMMIT DROP`.execute(
        trx
      );
    await work(trx);
  });

const start = Date.parse('2026-01-02T10:00:00Z');
const iso = (seconds: number) => new Date(start + seconds * 1000).toISOString();
const row = (
  second: number,
  measured: ReadingRow['measured'],
  seconds: number | null = 30,
  startedAt = iso(-5)
): ReadingRow => ({ at: iso(second), startedAt, seconds, measured });
const find = (report: ServerMeasurements, id: string) =>
  report.measures.find((measure) => measure.id === id)!;

const readCsv = async (
  trx: Transaction<DatabaseSchema>,
  from: number,
  to: number,
  now = to
) => {
  let text = '';
  for await (const part of rawCsv(
    trx,
    new Date(iso(from)),
    new Date(iso(to)),
    new Date(iso(now))
  ))
    text += part;
  expect(text.startsWith('\uFEFFTime,')).toBe(true);
  const [head, ...lines] = text.slice(1).trimEnd().split('\r\n');
  const names = head!.split(',');
  return lines.map((line) => {
    const cells = line.split(',');
    expect(cells).toHaveLength(names.length);
    return Object.fromEntries(names.map((name, i) => [name, cells[i]!]));
  });
};

it('shows only what can be worked out again from the downloaded readings', () =>
  inScratch(async (trx) => {
    // More than one batch, uneven seconds, and numbers that do not round well.
    const rows = Array.from({ length: 1200 }, (_, i) => {
      const noise = Math.abs(Math.sin(i * 7.13));
      return row(
        i * 30,
        {
          'app.memory': Math.round(noise * 1e9),
          'app.sent': i ? Math.round(noise * 3e7) : 'restart',
          'app.cpu': i % 50 ? Math.round(noise * 2.7e7) : null,
          'query.longest': noise / 3,
        },
        i ? 30 + noise / 7 : null
      );
    });
    await saveReadings(trx, rows);
    const end = 1200 * 30;
    const now = new Date(iso(end));
    await rollUpMeasurements(trx);
    const csv = await readCsv(trx, 0, end);
    const day = await readMeasurements(trx, '24h', now);
    const year = await readMeasurements(trx, '1y', now);

    for (const id of ['app.memory', 'app.sent', 'app.cpu', 'query.longest']) {
      const { label, unit, counter, per, place } = serverMeasures[id]!;
      const readings = csv
        .filter(
          (line) =>
            line.Measure === label.replaceAll(',', '') &&
            line['Counted in'] ===
              (place === 'application'
                ? 'Application'
                : 'Application container')
        )
        .filter((line) => line.Value !== '')
        .map((line) => {
          expect(line.Unit).toBe(unit);
          const seconds = counter ? Number(line.Seconds) : 1;
          const value = Number(line.Value);
          return {
            value,
            seconds,
            shown: value / seconds / per,
            at: line.Time,
          };
        });
      expect(readings.length).toBeGreaterThan(1100);
      const sum = (key: 'value' | 'seconds') =>
        readings.reduce((total, reading) => total + reading[key], 0);
      const sorted = readings.toSorted((a, b) => a.shown - b.shown);
      const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1]!;
      const near = (value: number | null, expected: number) =>
        expect(value! / expected).toBeCloseTo(1, 9);
      for (const report of [day, year]) {
        const measure = find(report, id);
        near(measure.average, sum('value') / sum('seconds') / per);
        near(measure.peak, sorted.at(-1)!.shown);
        expect(measure.peakAt).toBe(sorted.at(-1)!.at);
        if (counter) near(measure.total, sum('value'));
        else expect(measure.total).toBeNull();
      }
      near(find(day, id).p95, p95.shown);
      near(find(day, id).latest, readings.at(-1)!.shown);
      expect(find(day, id).latestAt).toBe(readings.at(-1)!.at);
      expect(find(year, id).p95).toBeNull();
    }
    // Digits are kept as they were read.
    expect(
      csv.filter((line) => line.Measure!.startsWith('Slowest'))[7]!.Value
    ).toBe(String(rows[7]!.measured['query.longest']));
  }));

it('marks time without a record, restarts and what could not be read', () =>
  inScratch(async (trx) => {
    await saveReadings(trx, [
      row(600, { people: 0, 'app.sent': 'restart' }, null),
      row(630, { people: 2, 'app.sent': 9 }),
      // The server was down for a while and counts from zero again.
      row(1000, { people: null, 'app.sent': 'restart' }, null, iso(990)),
    ]);
    const lines = (await readCsv(trx, 0, 2000, 1200)).map((line) =>
      [
        line['Time (UTC)'],
        line.Measure,
        line.Value,
        line.Seconds,
        line['Server started (UTC)'],
        line.Note,
      ].join('|')
    );
    const up = '2026-01-02 09:59:55.000';
    const again = '2026-01-02 10:16:30.000';
    expect(lines).toEqual([
      '2026-01-02 10:09:30.000|All readings||570||No record',
      `2026-01-02 10:10:00.000|Network sent|||${up}|Counting started again here`,
      `2026-01-02 10:10:00.000|People connected|0||${up}|`,
      `2026-01-02 10:10:30.000|Network sent|9|30|${up}|`,
      `2026-01-02 10:10:30.000|People connected|2||${up}|`,
      '2026-01-02 10:16:10.000|All readings||340||No record',
      `2026-01-02 10:16:40.000|Network sent|||${again}|Counting started again here`,
      `2026-01-02 10:16:40.000|People connected|||${again}|Not measured`,
      // Up to now, and not into the future.
      '2026-01-02 10:20:00.000|All readings||200||No record',
    ]);
    const report = await readMeasurements(trx, '24h', new Date(iso(1200)));
    expect(find(report, 'app.sent')).toMatchObject({ total: 9, peak: 0.3 });
    expect(find(report, 'app.received')).toMatchObject({
      since: null,
      average: null,
      peak: null,
    });
    // A period from before there was any record.
    expect(await readCsv(trx, -7200, -3600)).toEqual([
      expect.objectContaining({ Seconds: '3600', Note: 'No record' }),
    ]);
  }));

it('downloads content by Workspace with identifiers only', () =>
  inScratch(async (trx) => {
    const minute = start / 60_000;
    await saveTraffic(trx, [
      { minute, workspaceId: '', spaceId: '', rx: 5, tx: 8 },
      { minute, workspaceId: 'w', spaceId: 's', rx: 1, tx: 2 },
      // Not over yet.
      { minute: minute + 9, workspaceId: '', spaceId: '', rx: 7, tx: 7 },
    ]);
    const sample = {
      nodes: '4',
      records: '1',
      nodeBytes: '10',
      documentBytes: '20',
      files: '2',
      fileBytes: '123456789012',
      movedFileBytes: '0',
      historyBytes: '30',
    };
    await saveCapacity(
      trx,
      [{ workspaceId: 'w', spaceId: '', ...sample }],
      new Date(iso(61))
    );
    const lines = (await readCsv(trx, 0, 570)).filter((line) => !line.Note);
    expect(lines).toHaveLength(4 + 8);
    expect(lines[3]).toMatchObject({
      Time: iso(60),
      Measure: 'Content sent',
      Value: '2',
      Seconds: '60',
      'Workspace ID': 'w',
      'Space ID': 's',
    });
    expect(lines).toContainEqual(
      expect.objectContaining({
        Time: iso(61),
        Measure: 'Attachments',
        Value: '123456789012',
        Unit: 'bytes',
        'Workspace ID': 'w',
      })
    );
  }));

it('completes the last hour later, and does not double what two processes read', () =>
  inScratch(async (trx) => {
    const hours = async () =>
      (
        await readMeasurementPoints(trx, '7d', 'people', new Date(iso(7200)))
      ).points.map(({ average, peak }) => [average, peak]);
    await saveReadings(trx, [row(0, { people: 10 })]);
    await rollUpMeasurements(trx);
    await saveReadings(trx, [
      row(60, { people: 20 }),
      row(3600, { people: 40 }),
    ]);
    // The same reading once more, as after a write with an unknown outcome.
    await saveReadings(trx, [row(60, { people: 20 })]);
    // Another process a few seconds later stays out.
    await saveReadings(trx, [
      row(70, { people: 999 }, 30, iso(-900)),
      row(3607, { people: 999 }, 30, iso(-900)),
    ]);
    await rollUpMeasurements(trx);
    expect(await hours()).toEqual([
      [15, 20],
      [40, 40],
    ]);
  }));

it('keeps readings for as long as what is worked out from them', () =>
  inScratch(async (trx) => {
    await saveReadings(trx, [row(0, { people: 1 })]);
    await rollUpMeasurements(trx);
    const left = async (days: number) => {
      await expireUsage(trx, new Date(start + days * 86_400_000));
      const { rows } = await sql<{ readings: number; results: number }>`
        SELECT (SELECT count(*)::int FROM usage_readings) AS readings,
          (SELECT count(*)::int FROM usage_measurements) AS results`.execute(
        trx
      );
      return rows[0];
    };
    expect(await left(399)).toEqual({ readings: 1, results: 2 });
    expect(await left(401)).toEqual({ readings: 0, results: 0 });
  }));
