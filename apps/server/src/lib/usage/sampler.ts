import type { Kysely } from 'kysely';

import {
  secondsBetweenReadings,
  secondsBetweenSizes,
  serverMeasures,
} from '@colanode/core';
import type { DatabaseSchema } from '@colanode/server/data/schema';

import { queryCounter, type Readings } from './readings';
import {
  emptyReading,
  mergeReadings,
  readApplication,
  readDatabaseActivity,
  readDatabaseRights,
  readValkey,
  type Reading,
} from './sources';
import { readStorage } from './storage-use';

export type LiveCounts = {
  /** Only how many, never who. */
  connected: () => { people: number; connections: number };
  /** Bytes on the connections that the server accepted. */
  traffic: () => Record<string, number>;
};

const measuresEvery = (seconds: number) =>
  Object.keys(serverMeasures).filter(
    (id) => serverMeasures[id]!.every === seconds
  );
const usual = measuresEvery(secondsBetweenReadings);
const sizes = measuresEvery(secondsBetweenSizes);
const sizesEach = secondsBetweenSizes / secondsBetweenReadings;
const patienceMs = 10_000;

/** One source that fails or hangs must not cost the others their reading. */
const patiently = async (
  work: Promise<Reading>,
  onFailure: (error: unknown) => void
) => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Too slow')), patienceMs);
  });
  try {
    return await Promise.race([work, late]);
  } catch (error) {
    onFailure(error);
    return emptyReading();
  } finally {
    clearTimeout(timer);
  }
};

/** Reads everything at the same moment, so that places can be compared. */
export const startSampler = (
  db: Kysely<DatabaseSchema>,
  readings: Readings,
  live: LiveCounts,
  onFailure: (error: unknown) => void
) => {
  let current: Promise<void> | undefined;
  let round = 0;

  const read = async () => {
    const withSizes = round++ % sizesEach === 0;
    const rights = readDatabaseRights(db);
    // Whoever needs the rights reports that they could not be read.
    rights.catch(() => {});
    const found = await Promise.all(
      [
        readApplication(),
        readValkey(),
        rights.then((may) => readDatabaseActivity(db, may)),
        ...(withSizes ? [rights.then((may) => readStorage(db, may))] : []),
      ].map((work) => patiently(work, onFailure))
    );
    readings.add(
      withSizes ? [...usual, ...sizes] : usual,
      mergeReadings([
        ...found,
        { levels: live.connected(), counters: live.traffic() },
        queryCounter.read(),
      ])
    );
  };
  const run = () => {
    // A slow reading is skipped, not queued behind itself.
    current ??= read()
      .catch(onFailure)
      .finally(() => {
        current = undefined;
      });
  };
  run();
  const timer = setInterval(run, secondsBetweenReadings * 1000);
  timer.unref();

  return async () => {
    clearInterval(timer);
    await current;
    // What was counted since the last reading would be lost otherwise.
    await read().catch(onFailure);
  };
};
