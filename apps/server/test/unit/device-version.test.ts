import Fastify from 'fastify';
import { afterAll, expect, it } from 'vitest';

import { ApiHeader } from '@colanode/core';
import { clientDecorator } from '@colanode/server/api/client/plugins/client';
import { alterDevicesVersionColumn } from '@colanode/server/data/migrations/00054-alter-devices-version-column';

import { db, pg } from '../helpers/notion-database';

afterAll(async () => {
  await db.destroy();
});

it('widens the device version without changing existing metadata and rejects a lossy down migration', async () => {
  await pg.exec(
    "CREATE TABLE devices (id text primary key, version varchar(30) not null); INSERT INTO devices VALUES ('old', 'v0.3.0-alpha.3')"
  );
  await alterDevicesVersionColumn.up(db);
  const buildVersion = 'ci-' + 'a'.repeat(40);
  await pg.query('INSERT INTO devices VALUES ($1, $2)', ['new', buildVersion]);
  expect((await pg.query('SELECT * FROM devices ORDER BY id')).rows).toEqual([
    { id: 'new', version: buildVersion },
    { id: 'old', version: 'v0.3.0-alpha.3' },
  ]);
  await expect(alterDevicesVersionColumn.down!(db)).rejects.toThrow(
    /too long/i
  );
  expect(
    (await pg.query('SELECT version FROM devices WHERE id = $1', ['new'])).rows
  ).toEqual([{ version: buildVersion }]);
  await pg.query('DELETE FROM devices WHERE id = $1', ['new']);
  await alterDevicesVersionColumn.down!(db);
  expect((await pg.query('SELECT * FROM devices')).rows).toEqual([
    { id: 'old', version: 'v0.3.0-alpha.3' },
  ]);
});

it('uses a full CI version and bounds oversized metadata in the real request decorator', async () => {
  const app = Fastify();
  await app.register(clientDecorator);
  app.get('/client', async (request) => ({
    version: request.client.version,
    platform: request.client.platform,
  }));
  try {
    const buildVersion = 'ci-' + 'a'.repeat(40);
    expect(
      (
        await app.inject({
          url: '/client',
          headers: { [ApiHeader.ClientVersion]: buildVersion },
        })
      ).json()
    ).toEqual({ version: buildVersion, platform: 'unknown' });
    expect(
      (
        await app.inject({
          url: '/client',
          headers: {
            [ApiHeader.ClientVersion]: 'v0.3.0',
            [ApiHeader.ClientPlatform]: 'web',
          },
        })
      ).json()
    ).toEqual({ version: 'v0.3.0', platform: 'web' });
    const oversized = 'x'.repeat(300);
    const result = await app.inject({
      url: '/client',
      headers: {
        [ApiHeader.ClientVersion]: oversized,
        [ApiHeader.ClientPlatform]: oversized,
      },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({
      version: 'x'.repeat(252) + '...',
      platform: 'x'.repeat(252) + '...',
    });
  } finally {
    await app.close();
  }
});
