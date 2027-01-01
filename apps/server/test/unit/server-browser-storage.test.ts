import Fastify from 'fastify';
import {
  validatorCompiler,
  serializerCompiler,
} from 'fastify-type-provider-zod';
import { afterAll, expect, it, vi } from 'vitest';

import { serverBrowserStorageRoutes } from '@colanode/server/api/client/routes/accounts/server-browser-storage';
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

const MB = 1024 * 1024;

it('changes nothing until an operator does, and refuses other accounts, stale writes and impossible amounts', async () => {
  await pg.exec(
    "CREATE TABLE accounts (id text primary key, status integer); CREATE TABLE server_operators (account_id text primary key); INSERT INTO accounts VALUES ('operator',1),('inactive',0),('member',1)"
  );
  await createServerAppearance.up(db);
  await createServerNotice.up(db);
  await createServerBrowserStorage.up(db);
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
  app.register(serverBrowserStorageRoutes, { prefix: '/browser-storage' });
  const read = async () => (await app.inject('/config')).json().browserStorage;
  const policy = {
    text: { default: 64 * MB, max: 256 * MB },
    files: { default: null, max: 1024 * MB, keep: false, days: 3 },
  };
  const change = (actor: string, next: object = policy, expectedVersion = 0) =>
    app.inject({
      method: 'PATCH',
      url: '/browser-storage/',
      headers: { actor },
      payload: { policy: next, expectedVersion },
    });

  const unset = {
    text: { default: null, max: null },
    files: { default: null, max: null, keep: true, days: null },
    version: 0,
  };
  expect(await read()).toEqual(unset);
  expect((await change('member')).statusCode).toBe(403);
  expect((await change('inactive')).statusCode).toBe(403);
  for (const text of [
    { default: 256 * MB, max: 64 * MB },
    { default: 1024, max: null },
    { default: -MB, max: null },
  ])
    expect((await change('operator', { ...policy, text })).statusCode).toBe(
      400
    );
  expect(
    (
      await change('operator', {
        ...policy,
        files: { ...policy.files, days: 0 },
      })
    ).statusCode
  ).toBe(400);
  expect(await read()).toEqual(unset);

  expect((await change('operator')).json()).toEqual({ ...policy, version: 1 });
  expect((await change('operator')).statusCode).toBe(409);
  expect(await read()).toEqual({ ...policy, version: 1 });
  await createServerBrowserStorage.down!(db);
});
