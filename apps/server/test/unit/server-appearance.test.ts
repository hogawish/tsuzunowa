import Fastify from 'fastify';
import {
  validatorCompiler,
  serializerCompiler,
} from 'fastify-type-provider-zod';
import { afterAll, expect, it, vi } from 'vitest';

import { serverAppearanceRoutes } from '@colanode/server/api/client/routes/accounts/server-appearance';
import { serverNoticeRoutes } from '@colanode/server/api/client/routes/accounts/server-notice';
import { configGetRoute } from '@colanode/server/api/config';
import { createServerAppearance } from '@colanode/server/data/migrations/00055-create-server-appearance';
import { createServerNotice } from '@colanode/server/data/migrations/00084-create-server-notice';
import { createServerBrowserStorage } from '@colanode/server/data/migrations/00086-create-server-browser-storage';
import { createServerInstance } from '@colanode/server/data/migrations/00103-create-server-instance';

import { db, pg } from '../helpers/notion-database';

vi.mock('@colanode/server/data/database', async () => ({
  database: (await import('../helpers/notion-database')).db,
}));
// The standard server setup initializes Redis, which this isolated fixture does not use.
vi.mock('@colanode/server/data/redis', () => ({
  initRedis: async () => {},
  redis: null,
}));
vi.mock('@colanode/server/lib/config', () => ({
  config: {
    administration: { operatorAccountIds: ['operator', 'inactive'] },
    name: 'test',
    chat: { enabled: true },
    account: { google: { enabled: false } },
    scopedDocumentSync: false,
    trash: { days: 0 },
  },
}));
vi.mock('@colanode/server/lib/agent-keys', () => ({}));
vi.mock('@colanode/server/lib/sign-in-provider/settings', () => ({
  readActiveProvider: async () => null,
}));

const app = Fastify();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

it('persists the operator default, rejects other accounts and stale writes, and publishes only the theme and revision', async () => {
  await pg.exec(
    "CREATE TABLE accounts (id text primary key, status integer); CREATE TABLE server_operators (account_id text primary key); INSERT INTO accounts VALUES ('operator',1),('inactive',0),('member',1)"
  );
  await createServerAppearance.up(db);
  await createServerBrowserStorage.up(db);
  await createServerNotice.up(db);
  await createServerInstance.up(db);
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('onRequest', async (request) => {
    Object.assign(request, {
      account: { id: request.headers.actor },
      client: { ip: null },
    });
  });
  app.register(configGetRoute);
  app.register(serverAppearanceRoutes, { prefix: '/appearance' });
  app.register(serverNoticeRoutes, { prefix: '/notice' });
  const read = async () => (await app.inject('/config')).json().appearance;
  const change = (actor: string, theme = 'tsuzunowa', expectedVersion = 0) =>
    app.inject({
      method: 'PATCH',
      url: '/appearance/',
      headers: { actor },
      payload: { theme, expectedVersion },
    });
  expect(await read()).toEqual({ theme: 'classic', version: 0 });
  expect((await change('member')).statusCode).toBe(403);
  expect((await change('inactive')).statusCode).toBe(403);
  expect((await change('operator', 'other')).statusCode).toBe(400);
  expect((await change('operator')).json()).toEqual({
    theme: 'tsuzunowa',
    version: 1,
  });
  expect((await change('operator', 'classic')).statusCode).toBe(409);
  expect(await read()).toEqual({ theme: 'tsuzunowa', version: 1 });
  expect((await change('operator', 'classic', 1)).statusCode).toBe(200);
  expect(await read()).toEqual({ theme: 'classic', version: 2 });

  const readNotice = async () => (await app.inject('/config')).json().notice;
  const notify = (
    actor: string,
    message: string,
    expectedVersion = 0,
    tone = 'warning'
  ) =>
    app.inject({
      method: 'PATCH',
      url: '/notice/',
      headers: { actor },
      payload: { message, tone, expectedVersion },
    });
  expect(await readNotice()).toEqual({ message: '', tone: 'info', version: 0 });
  expect((await notify('member', 'Trial')).statusCode).toBe(403);
  expect((await notify('inactive', 'Trial')).statusCode).toBe(403);
  for (const message of ['two\nlines', 'a'.repeat(201)])
    expect((await notify('operator', message)).statusCode).toBe(400);
  expect((await notify('operator', 'Trial', 0, 'other')).statusCode).toBe(400);
  const trial = { message: '試用です', tone: 'warning', version: 1 };
  expect((await notify('operator', ' 試用です ')).json()).toEqual(trial);
  expect((await notify('operator', 'Other')).statusCode).toBe(409);
  expect((await notify('operator', '試用です', 1)).json()).toEqual(trial);
  expect(await readNotice()).toEqual(trial);
  expect((await notify('operator', '', 1)).statusCode).toBe(200);
  expect(await readNotice()).toEqual({
    message: '',
    tone: 'warning',
    version: 2,
  });
  await createServerNotice.down!(db);
  await createServerAppearance.down!(db);
});
