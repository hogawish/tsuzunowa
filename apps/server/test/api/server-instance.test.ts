import { afterAll, beforeAll, expect, it } from 'vitest';

import { database, migrate } from '@colanode/server/data/database';
import { createServerInstance } from '@colanode/server/data/migrations/00103-create-server-instance';

import { buildTestApp } from '../helpers/app';
import { buildAuthHeader, createAccount, createDevice } from '../helpers/seed';

const app = buildTestApp();
beforeAll(async () => {
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

const read = async () =>
  (await app.inject('/config')).json().instanceId as string;

it('says which server it is, to everyone and to who is let in', async () => {
  const instanceId = await read();
  expect(instanceId).toMatch(/^[\w-]{16,64}$/);

  const account = await createAccount({
    email: 'server-instance@example.com',
    password: 'Password123!',
  });
  const { token } = await createDevice({ accountId: account.id });
  const response = await app.inject({
    method: 'POST',
    url: '/client/v1/accounts/sync',
    headers: buildAuthHeader(token),
  });
  expect(response.statusCode).toBe(200);
  expect(response.json().serverInstanceId).toBe(instanceId);
});

it('stays the same after a restart, and differs for a new database', async () => {
  const instanceId = await read();
  await migrate();
  expect(await read()).toBe(instanceId);

  await database.transaction().execute(async (trx) => {
    await createServerInstance.down?.(trx);
    await createServerInstance.up(trx);
  });
  expect(await read()).not.toBe(instanceId);
});
