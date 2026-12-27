import { sql } from 'kysely';
import { expect, it } from 'vitest';

import { database } from '@colanode/server/data/database';
import { TrafficCollector } from '@colanode/server/lib/usage/collector';
import {
  saveTraffic,
  saveCapacity,
  expireUsage,
} from '@colanode/server/lib/usage/history';

it('bounds details without dropping server traffic and resets a detached batch', () => {
  const c = new TrafficCollector(3);
  c.record('rx', 15, 'w', 's', 0);
  c.record('tx', 5, 'w', 'b', 0);
  c.record('tx', 7, 'x', 's', 0);
  c.record('rx', -1, 'w', 's', 0);
  const { rows, overflow } = c.drain();
  expect(overflow).toBe(true);
  expect(rows).toEqual([
    { minute: 0, workspaceId: '', spaceId: '', rx: 15, tx: 12 },
    { minute: 0, workspaceId: 'w', spaceId: '', rx: 15, tx: 5 },
    { minute: 0, workspaceId: 'w', spaceId: 's', rx: 15, tx: 0 },
  ]);
  expect(c.drain()).toEqual({ rows: [], overflow: false });
});

it('adds process deltas, keeps latest capacity and expires each UTC series independently', async () => {
  await database.transaction().execute(async (trx) => {
    for (const name of ['usage_traffic', 'usage_capacity']) {
      await sql`CREATE TEMP TABLE ${sql.id(name)} (LIKE ${sql.id('public', name)} INCLUDING ALL) ON COMMIT DROP`.execute(
        trx
      );
    }
    const t = Date.parse('2026-01-01T00:00:00Z');
    const c = new TrafficCollector();
    c.record('tx', 10, 'w', 's', t);
    c.record('tx', 20, 'w', 's', t + 60000);
    c.record('rx', 5, 'w', undefined, t + 300000);
    await saveTraffic(trx, c.drain().rows);
    c.record('rx', 15, 'w', 's', t);
    await saveTraffic(trx, c.drain().rows);
    const report = async () =>
      (
        await sql`SELECT minutes,count(*)::int AS n,sum(rx_bytes)::text AS rx,sum(tx_bytes)::text AS tx FROM usage_traffic WHERE workspace_id='w' AND space_id='' GROUP BY minutes ORDER BY minutes`.execute(
          trx
        )
      ).rows;
    const row = (minutes: number, n = 1) => ({
      minutes,
      n,
      rx: '20',
      tx: '30',
    });
    expect(await report()).toEqual([row(1, 3), row(5, 2), row(60), row(1440)]);
    const space =
      await sql`SELECT rx_bytes::text AS rx,tx_bytes::text AS tx FROM usage_traffic WHERE workspace_id='w' AND space_id='s' AND minutes=1440`.execute(
        trx
      );
    expect(space.rows).toEqual([{ rx: '15', tx: '30' }]);
    const sample = {
      workspaceId: '',
      spaceId: '',
      nodes: '12',
      records: '2',
      nodeBytes: '5',
      documentBytes: '10',
      files: '1',
      fileBytes: '9007199254740993',
      movedFileBytes: '7',
      historyBytes: '12',
    };
    await saveCapacity(trx, [sample], new Date(t + 3600000));
    await saveCapacity(trx, [{ ...sample, nodes: '1' }], new Date(t));
    const capacity = async () =>
      (
        await sql`SELECT minutes,nodes::text AS n,file_bytes::text AS bytes FROM usage_capacity ORDER BY minutes,bucket`.execute(
          trx
        )
      ).rows;
    const gauge = (minutes: number, n: string) => ({
      minutes,
      n,
      bytes: sample.fileBytes,
    });
    expect(await capacity()).toEqual([
      gauge(60, '1'),
      gauge(60, '12'),
      gauge(1440, '12'),
    ]);
    const expire = (days: number) =>
      expireUsage(trx, new Date(t + days * 86400000));
    await expire(2);
    expect(await report()).toEqual([row(5, 2), row(60), row(1440)]);
    await expire(8);
    expect(await report()).toEqual([row(60), row(1440)]);
    await expire(91);
    expect(await report()).toEqual([row(1440)]);
    expect(await capacity()).toEqual([gauge(1440, '12')]);
    await expire(731);
    expect(await report()).toEqual([]);
    expect(await capacity()).toEqual([]);
  });
});
