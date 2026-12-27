import { z } from 'zod/v4';

import { usageRangeSchema } from './server-usage';

export type MeasurePlace =
  | 'people'
  | 'appContainer'
  | 'databaseContainer'
  | 'valkey'
  | 'database'
  | 'application'
  | 'storage';

export type MeasureUnit = 'bytes' | 'count' | 'ms' | 'µs';
export type ShownUnit =
  | 'bytes'
  | 'bytes/s'
  | 'cores'
  | 'count'
  | 'per second'
  | 'ms'
  | 'ms/s';

type Measure = {
  label: string;
  /** Where it is counted, which decides what it includes. */
  place: MeasurePlace;
  /** The unit of a reading. */
  unit: MeasureUnit;
  /** A reading is how much was counted since the one before it. */
  counter: boolean;
  /** Seconds between two readings. */
  every: number;
  /** The unit on the page. A counter is shown as a rate. */
  shown: ShownUnit;
  /** How many of `unit`, or of `unit` a second, make one of `shown`. */
  per: number;
};

type Kind = Pick<Measure, 'unit' | 'counter' | 'shown' | 'per'>;
const bytes: Kind = { unit: 'bytes', counter: false, shown: 'bytes', per: 1 };
const moved: Kind = { unit: 'bytes', counter: true, shown: 'bytes/s', per: 1 };
const cpu: Kind = { unit: 'µs', counter: true, shown: 'cores', per: 1e6 };
const count: Kind = { unit: 'count', counter: false, shown: 'count', per: 1 };
const events: Kind = {
  unit: 'count',
  counter: true,
  shown: 'per second',
  per: 1,
};

export const secondsBetweenReadings = 30;
export const secondsBetweenSizes = 300;
/** Everything recorded is kept this long, so that no result outlives it. */
export const usageKeptDays = 400;

const table = (
  place: MeasurePlace,
  rows: Record<string, [label: string, kind: Kind]>,
  every = secondsBetweenReadings
) =>
  Object.fromEntries(
    Object.entries(rows).map(([id, [label, kind]]) => [
      id,
      { label, place, every, ...kind },
    ])
  );

const container = (id: string): Record<string, [string, Kind]> => ({
  [id + '.cpu']: ['CPU', cpu],
  [id + '.memory']: ['Memory', bytes],
  [id + '.received']: ['Network, received', moved],
  [id + '.sent']: ['Network, sent', moved],
  [id + '.disk.read']: ['Disk, read', moved],
  [id + '.disk.written']: ['Disk, written', moved],
});

/**
 * Everything that this Tsuzunowa measures about itself, in the order it is
 * shown. The rest of the server that it runs on is not its business.
 */
export const serverMeasures: Record<string, Measure> = {
  ...table('people', {
    'traffic.received': ['Received', moved],
    'traffic.sent': ['Sent', moved],
  }),
  ...table('appContainer', container('app')),
  ...table('databaseContainer', container('db')),
  ...table('valkey', {
    'valkey.cpu': ['CPU', cpu],
    'valkey.memory': ['Memory', bytes],
    'valkey.received': ['Network, received', moved],
    'valkey.sent': ['Network, sent', moved],
  }),
  ...table('database', {
    'database.connections': ['Connections', count],
    'database.active': ['Connections running a query', count],
    'database.transactions': ['Transactions', events],
    'database.read': ['Read from outside its cache', moved],
    'database.hit': ['Read from its cache', moved],
  }),
  ...table('application', {
    people: ['People connected', count],
    connections: ['Open connections', count],
    queries: ['Database queries', events],
    'query.time': [
      'Time spent in queries',
      { unit: 'µs', counter: true, shown: 'ms/s', per: 1000 },
    ],
    'query.longest': [
      'Slowest query between two readings',
      { unit: 'ms', counter: false, shown: 'ms', per: 1 },
    ],
  }),
  ...table(
    'storage',
    {
      'storage.attachments': ['Attachments', bytes],
      'storage.uploading': ['Unfinished uploads', bytes],
      'storage.copies': ['Copies of moved attachments', bytes],
      'storage.external': ['Attachments in external storage', bytes],
      'database.size': ['Database files, with indexes', bytes],
      'database.indexes': ['Indexes, part of the database files', bytes],
      'database.wal': ['Write-ahead log of the database', bytes],
    },
    secondsBetweenSizes
  ),
};

/** All of these are worked out from the readings. */
export const serverMeasurementsSchema = z.object({
  range: usageRangeSchema,
  from: z.iso.datetime(),
  to: z.iso.datetime(),
  /** One for each measure. What was never measured has only nulls. */
  measures: z.array(
    z.object({
      id: z.string(),
      since: z.iso.datetime().nullable(),
      latest: z.number().nullable(),
      latestAt: z.iso.datetime().nullable(),
      average: z.number().nullable(),
      /** What a counter counted in the period, in its own unit. */
      total: z.number().nullable(),
      /** 95% of the readings were at or below this. */
      p95: z.number().nullable(),
      /** The last reading at or above `p95`. */
      p95At: z.iso.datetime().nullable(),
      peak: z.number().nullable(),
      peakAt: z.iso.datetime().nullable(),
      /** What the container or the database may use at most, now. */
      limit: z.number().nullable(),
    })
  ),
});
export type ServerMeasurements = z.infer<typeof serverMeasurementsSchema>;

export const serverMeasurementPointsSchema = z.object({
  range: usageRangeSchema,
  minutes: z.number().int().positive(),
  from: z.iso.datetime(),
  to: z.iso.datetime(),
  /**
   * Whole hours or days of UTC. Of the first and the last one, only what is
   * between `from` and `to` is counted, as in the measurements.
   */
  points: z.array(
    z.object({
      at: z.iso.datetime(),
      average: z.number(),
      peak: z.number(),
      peakAt: z.iso.datetime(),
    })
  ),
});
export type ServerMeasurementPoints = z.infer<
  typeof serverMeasurementPointsSchema
>;
