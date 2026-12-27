import { expect, it } from 'vitest';

import { checkLimit, measureGrowth } from '@colanode/server/lib/usage/forecast';

const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));
const now = day(0);
const thresholds = { warnPercent: 80, criticalPercent: 95 };
const check = (usedBytes: number, rates: number[]) =>
  checkLimit(
    { id: 'disk', usedBytes, limitBytes: 1000 },
    rates,
    thresholds,
    now
  );

it('needs two days of samples and scales content to the whole database', () => {
  const sample = (n: number) => ({
    at: day(n),
    attachmentBytes: 100 * n,
    movedBytes: 40 * n,
    contentBytes: 100 + 10 * n,
  });
  expect(measureGrowth([], 7, 500)).toBeNull();
  expect(measureGrowth([sample(0), sample(1)], 7, 500)).toBeNull();
  expect(measureGrowth([0, 5, 10].map(sample), 7, 400)).toEqual({
    days: 5,
    attachmentBytesPerDay: 100,
    serverAttachmentBytesPerDay: 60,
    databaseBytesPerDay: 20,
  });
});

it('marks each level and gives the range of dates', () => {
  expect(check(799, []).level).toBe('ok');
  expect(check(800, []).level).toBe('warning');
  expect(check(950, []).level).toBe('critical');
  expect(check(800, []).reach).toBeNull();
  expect(check(800, [100, 50]).reach).toEqual({
    earliest: day(2).toISOString(),
    latest: day(4).toISOString(),
  });
  expect(check(800, [100, -5]).reach).toEqual({
    earliest: day(2).toISOString(),
    latest: null,
  });
  expect(check(800, [0, 0]).reach).toEqual({ earliest: null, latest: null });
  expect(check(1200, [10]).reach?.earliest).toBe(now.toISOString());
});
