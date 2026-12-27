import { afterEach, expect, it, vi } from 'vitest';

import { recordTraffic, traffic } from '@colanode/server/lib/usage/collector';
import type { Readings } from '@colanode/server/lib/usage/readings';
import { startUsageHistory } from '@colanode/server/lib/usage/service';

const { maintain, write, warn, save, sampler } = vi.hoisted(() => ({
  save: vi.fn(async () => {}),
  sampler: { start: vi.fn(), stop: vi.fn(async () => {}) },
  maintain: vi.fn(async () => {}),
  write: vi.fn(async () => {}),
  warn: vi.fn(),
}));
vi.mock('@colanode/server/lib/logger', () => ({
  createLogger: () => ({ warn }),
}));
vi.mock('@colanode/server/lib/usage/history', () => ({
  maintainUsage: maintain,
  saveTraffic: write,
}));

vi.mock('@colanode/server/lib/usage/measurements', () => ({
  saveReadings: save,
}));
vi.mock('@colanode/server/lib/usage/sampler', () => ({
  startSampler: (_: unknown, readings: Readings) => {
    sampler.start(readings);
    return sampler.stop;
  },
}));

const live = {
  connected: () => ({ people: 2, connections: 3 }),
  traffic: () => ({}),
};
const add = (people: number) =>
  (sampler.start.mock.lastCall![0] as Readings).add(['people'], {
    levels: { people },
    counters: {},
  });
const people = (value: number) =>
  expect.objectContaining({ measured: { people: value } });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  traffic.drain();
});

it('only runs expiry when disabled', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  vi.stubEnv('TSUZUNOWA_USAGE_ENABLED', 'false');
  const stop = startUsageHistory(live);
  recordTraffic('rx', 2, 'w');
  await vi.advanceTimersByTimeAsync(3600000);
  await stop();
  expect(maintain).toHaveBeenCalledWith(
    expect.anything(),
    expect.any(Date),
    false
  );
  expect(write).not.toHaveBeenCalled();
  expect(sampler.start).not.toHaveBeenCalled();
  expect(traffic.drain().rows).toEqual([]);
});

it('survives a failed batch, then flushes fresh deltas when closing', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  vi.stubEnv('TSUZUNOWA_USAGE_ENABLED', 'true');
  write.mockRejectedValueOnce(new Error('test'));
  save.mockRejectedValueOnce(new Error('test'));
  const stop = startUsageHistory(live);
  recordTraffic('rx', 2, 'w');
  add(1);
  await vi.advanceTimersByTimeAsync(60000);
  recordTraffic('tx', 13, 'w');
  add(2);
  await stop();
  expect(warn).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenLastCalledWith(expect.anything(), [
    expect.objectContaining({ workspaceId: '', rx: 0, tx: 13 }),
    expect.objectContaining({ workspaceId: 'w', rx: 0, tx: 13 }),
  ]);
  expect(vi.getTimerCount()).toBe(0);
  expect(sampler.stop).toHaveBeenCalledTimes(1);
  // Unlike traffic, a reading that was not written is written again.
  expect(save).toHaveBeenLastCalledWith(expect.anything(), [
    people(1),
    people(2),
  ]);
});
