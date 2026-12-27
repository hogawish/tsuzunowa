import { sql, type Transaction } from 'kysely';
import { expect, it } from 'vitest';

import {
  type ServerMeasurements,
  serverMeasures,
  type UsageRange,
} from '@colanode/core';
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
import { readUsageSeries } from '@colanode/server/lib/usage/report';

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

/** What the readings of a downloaded period come to, for one measure. */
const workOut = (csv: Record<string, string>[], id: string) => {
  const { label, counter, per } = serverMeasures[id]!;
  const readings = csv
    .filter(
      (line) =>
        line.Measure === label.replaceAll(',', '') &&
        line['Counted in'] === 'Application container' &&
        line.Value !== ''
    )
    .map((line) => {
      const value = Number(line.Value);
      const seconds = counter ? Number(line.Seconds) : 1;
      return { value, seconds, shown: value / seconds / per, at: line.Time! };
    });
  const sum = (of: typeof readings, key: 'value' | 'seconds') =>
    of.reduce((total, reading) => total + reading[key], 0);
  const summary = (of: typeof readings) => {
    const peak = Math.max(...of.map(({ shown }) => shown));
    return {
      average: sum(of, 'value') / sum(of, 'seconds') / per,
      peak,
      peakAt: of.findLast(({ shown }) => shown === peak)!.at,
      total: counter ? sum(of, 'value') : null,
    };
  };
  const buckets = (minutes: number) =>
    Map.groupBy(readings, ({ at }) => {
      const width = minutes * 60_000;
      return new Date(Math.floor(Date.parse(at) / width) * width).toISOString();
    });
  return { ...summary(readings), buckets, summary, count: readings.length };
};

it('counts the part of the first day of a year that is in the period', () =>
  inScratch(async (trx) => {
    const at = (time: string, value: number): ReadingRow => ({
      at: new Date(time).toISOString(),
      startedAt: '2025-01-01T00:00:00.000Z',
      seconds: 30,
      measured: { 'app.memory': value },
    });
    await saveReadings(trx, [
      at('2025-12-27T13:00:00Z', 300),
      at('2025-12-28T12:00:00Z', 100),
      at('2025-12-29T12:00:00Z', 100),
      at('2026-12-27T11:00:00Z', 0),
    ]);
    await rollUpMeasurements(trx);
    const report = await readMeasurements(
      trx,
      '1y',
      new Date('2026-12-27T12:00:00Z')
    );
    expect(find(report, 'app.memory')).toMatchObject({
      average: 125,
      peak: 300,
      peakAt: '2025-12-27T13:00:00.000Z',
    });
  }));

const dayS = 86_400;
const lengths: Record<UsageRange, number> = {
  '24h': 1,
  '7d': 7,
  '30d': 30,
  '1y': 365,
};
it.each([
  ['at midnight', '2026-01-02T00:00:00.000Z'],
  ['during the day', '2026-01-02T10:20:30.000Z'],
])(
  'gives the table, the chart and the CSV one period when it ends %s',
  (_, end) =>
    inScratch(async (trx) => {
      const now = (Date.parse(end) - start) / 1000;
      const edges = Object.values(lengths).map((days) => now - days * dayS);
      // On both sides of each edge.
      const seconds = [
        ...edges.flatMap((edge) => [edge - 40, edge - 0.001, edge, edge + 40]),
        ...[now - 40, now - 0.001, now, now + 40],
        ...Array.from({ length: 1260 }, (_, i) => now - 366 * dayS + i * 25117),
        ...Array.from({ length: 170 }, (_, i) => now - dayS + 100 + i * 501),
      ].toSorted((a, b) => a - b);
      // The highest of a period and all shorter ones is just outside of it.
      const outside = new Map([
        ...Object.values(lengths).map(
          (days) => [now - days * dayS - 0.001, days * 1e10] as const
        ),
        [now, 1e14],
      ]);
      const rows = seconds.map((second, i) => {
        const noise = Math.abs(Math.sin(i * 7.13));
        const value = outside.get(second) ?? Math.round(noise * 1e9);
        const kind = outside.has(second) ? 0 : i % 9;
        return row(
          second,
          {
            // A zero that was read, one that could not be read, and a restart.
            'app.memory': kind === 1 ? 0 : kind === 2 ? null : value,
            'app.sent': kind === 1 ? 0 : kind === 3 ? 'restart' : value,
          },
          30 + noise * 5
        );
      });
      const check = async () => {
        for (const range of Object.keys(lengths) as UsageRange[]) {
          const until = new Date(end);
          const report = await readMeasurements(trx, range, until);
          expect(report.to).toBe(end);
          const csv = await readCsv(
            trx,
            (Date.parse(report.from) - start) / 1000,
            now
          );
          for (const id of ['app.memory', 'app.sent']) {
            const expected = workOut(csv, id);
            expect(expected.count).toBeGreaterThan(50);
            const near = (value: number | null, wanted: number) =>
              expect(value! / wanted).toBeCloseTo(1, 9);
            const shown = find(report, id);
            near(shown.average, expected.average);
            near(shown.peak, expected.peak);
            if (id === 'app.memory')
              expect(shown.peak).toBeLessThan(lengths[range] * 1e10);
            expect(shown.peakAt).toBe(expected.peakAt);
            if (expected.total === null) expect(shown.total).toBeNull();
            else near(shown.total, expected.total);

            const chart = await readMeasurementPoints(trx, range, id, until);
            expect(chart).toMatchObject({ from: report.from, to: report.to });
            const buckets = expected.buckets(chart.minutes);
            expect(chart.points.map(({ at }) => at)).toEqual([
              ...buckets.keys(),
            ]);
            for (const point of chart.points) {
              const wanted = expected.summary(buckets.get(point.at)!);
              expect(point.average).toBeCloseTo(wanted.average, 3);
              expect(point.peak).toBeCloseTo(wanted.peak, 3);
              expect(point.peakAt).toBe(wanted.peakAt);
            }
            expect(Math.max(...chart.points.map(({ peak }) => peak))).toBe(
              shown.peak
            );
          }
        }
      };
      // Before anything is kept by the hour or day, with the last hours
      // missing from it, and with everything.
      await saveReadings(trx, rows.slice(0, -100));
      await check();
      await rollUpMeasurements(trx);
      await saveReadings(trx, rows.slice(-100));
      await check();
      await rollUpMeasurements(trx);
      await check();
    }),
  60_000
);

it('adds up the content traffic of the period that it names', () =>
  inScratch(async (trx) => {
    const now = new Date('2026-01-02T10:20:00.000Z');
    const scope = { workspaceId: '', spaceId: '' };
    for (const range of Object.keys(lengths) as UsageRange[]) {
      const { from } = await readUsageSeries(trx, { range }, '', now);
      const minute = (time: string) => Date.parse(time) / 60_000;
      await saveTraffic(trx, [
        { minute: minute(from) - 1, ...scope, rx: 1e6, tx: 0 },
        { minute: minute(from), ...scope, rx: 3, tx: 5 },
      ]);
    }
    await saveTraffic(trx, [
      { minute: now.getTime() / 60_000 - 1, ...scope, rx: 7, tx: 11 },
    ]);
    for (const range of Object.keys(lengths) as UsageRange[]) {
      const series = await readUsageSeries(trx, { range }, '', now);
      const csv = await readCsv(
        trx,
        (Date.parse(series.from) - start) / 1000,
        (now.getTime() - start) / 1000
      );
      const sum = (name: string) =>
        csv
          .filter((line) => line.Measure === name)
          .reduce((total, line) => total + Number(line.Value), 0);
      expect(sum('Content received')).toBeGreaterThanOrEqual(10);
      expect(
        series.traffic.reduce((total, { rxBytes }) => total + rxBytes, 0)
      ).toBe(sum('Content received'));
      expect(
        series.traffic.reduce((total, { txBytes }) => total + txBytes, 0)
      ).toBe(sum('Content sent'));
    }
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
