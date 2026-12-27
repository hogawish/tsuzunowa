import Fastify from 'fastify';
import {
  validatorCompiler,
  serializerCompiler,
} from 'fastify-type-provider-zod';
import { afterAll, expect, it, vi } from 'vitest';

import { serverAppearanceRoutes } from '@colanode/server/api/client/routes/accounts/server-appearance';
import { configGetRoute } from '@colanode/server/api/config';
import { createServerAppearance } from '@colanode/server/data/migrations/00055-create-server-appearance';
import { createServerBrowserStorage } from '@colanode/server/data/migrations/00093-create-server-browser-storage';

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
  },
}));
vi.mock('@colanode/server/lib/agent-keys', () => ({}));

const app = Fastify();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

it('persists the operator default, rejects other accounts and stale writes, and publishes only the theme and revision', async () => {
  await pg.exec(
    "CREATE TABLE accounts (id text primary key, status integer); INSERT INTO accounts VALUES ('operator',1),('inactive',0),('member',1)"
  );
  await createServerAppearance.up(db);
  await createServerBrowserStorage.up(db);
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
  await createServerAppearance.down!(db);
});
