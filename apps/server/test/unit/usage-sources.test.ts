import { expect, it } from 'vitest';

import { database } from '@colanode/server/data/database';
import {
  parseContainer,
  parseValkey,
  readDatabaseActivity,
  readValkey,
} from '@colanode/server/lib/usage/sources';

const network = `Inter-|   Receive  |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo:     500       5    0    0    0     0          0         0      500       5    0    0    0     0       0          0
  eth0:    1000      13    0    0    0     0          0         0      200       3    0    0    0     0       0          0
  eth1:      30       1    0    0    0     0          0         0        4       1    0    0    0     0       0          0
`;

it('reads one container without its loopback and droppable files', () => {
  const files = {
    memory: '5000\n',
    memoryMax: '9000\n',
    memoryStat: 'anon 1\ninactive_file 1500\n',
    cpu: 'usage_usec 2500000\nuser_usec 1\n',
    cpuMax: '150000 100000\n',
    disk: '8:0 rbytes=100 wbytes=200 rios=1 wios=2\n253:0 rbytes=100 wbytes=200 rios=1 wios=2\n259:0 rbytes=1 wbytes=2 rios=1 wios=2\n',
    network,
  };
  const disks = new Set(['8:0', '259:0']);
  expect(parseContainer('app', files, disks)).toEqual({
    levels: { 'app.memory': 3500 },
    counters: {
      'app.cpu': 2_500_000,
      'app.received': 1030,
      'app.sent': 204,
      // The layer on top of a disk counts the same data again.
      'app.disk.read': 101,
      'app.disk.written': 202,
    },
    limits: { 'app.memory': 9000, 'app.cpu': 1.5 },
  });
  // "max" is no limit, which is not a limit of zero.
  expect(
    parseContainer(
      'app',
      { ...files, memoryMax: 'max\n', cpuMax: 'max 100000\n' },
      disks
    ).limits
  ).toEqual({});
});

it('leaves out what it cannot read instead of reporting zero', () => {
  const nothing = { levels: {}, counters: {}, limits: {} };
  expect(parseValkey('# Memory\r\n')).toEqual(nothing);
  // Outside a container these files describe the whole server.
  expect(
    parseContainer(
      'app',
      { memory: null, cpu: 'usage_usec 5', disk: '', network },
      new Set(['8:0'])
    )
  ).toEqual(nothing);
  // No use of a disk so far is zero. Not knowing the disks is not.
  const used = (disk: string | null, disks: string[]) =>
    parseContainer('db', { memory: '1', disk }, new Set(disks)).counters;
  expect(used('', ['8:0'])).toEqual({
    'db.disk.read': 0,
    'db.disk.written': 0,
  });
  expect(used('', [])).toEqual({});
  expect(used(null, ['8:0'])).toEqual({});
});

it('asks the database only for what its account may read', async () => {
  const all = { activity: true, files: true, wal: true };
  const full = await readDatabaseActivity(database, all);
  expect(full.levels['database.connections']).toBeGreaterThan(0);
  expect(full.limits['database.connections']).toBeGreaterThan(0);
  expect(full.counters['database.transactions']).toBeGreaterThan(0);
  for (const id of ['db.cpu', 'db.memory'])
    expect({ ...full.counters, ...full.levels }[id]).toBeGreaterThan(0);

  const none = { activity: false, files: false, wal: false };
  const limited = await readDatabaseActivity(database, none);
  expect(limited.levels).toEqual({});
  expect(Object.keys(limited.counters).toSorted()).toEqual([
    'database.hit',
    'database.read',
    'database.transactions',
  ]);
});

it('reads what Valkey counts, whatever the end of a line', async () => {
  const info = [
    '# Memory',
    'used_memory:1500',
    'used_memory_human:1.5K',
    'maxmemory:0',
    'used_cpu_sys:1.250000',
    'used_cpu_user:0.5',
    'total_net_input_bytes:7',
    'total_net_output_bytes:9',
  ].join('\r\n');
  expect(parseValkey(info)).toEqual({
    levels: { 'valkey.memory': 1500 },
    counters: {
      'valkey.cpu': 1_750_000,
      'valkey.received': 7,
      'valkey.sent': 9,
    },
    limits: {},
  });
  expect((await readValkey()).levels['valkey.memory']).toBeGreaterThan(0);
});
