import { afterAll, expect, it } from 'vitest';

import { redis } from '@colanode/server/data/redis';

import { buildTestApp } from '../helpers/app';
import { buildAuthHeader, createAccount, createDevice } from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

it('says when a device may ask again, in a header a browser can read', async () => {
  const account = await createAccount();
  const { device, token } = await createDevice({ accountId: account.id });
  await redis.set(`rt:da:${device.id}`, '1000000', { PX: 41_500 });
  const response = await app.inject({
    method: 'GET',
    url: '/client/v1/workspaces/none/page-shares/none/export',
    headers: { ...buildAuthHeader(token), origin: 'http://localhost' },
  });
  expect(response.statusCode).toBe(429);
  // Rounded up, so that asking then is never too early.
  expect(Number(response.headers['retry-after'])).toBeGreaterThanOrEqual(41);
  expect(Number(response.headers['retry-after'])).toBeLessThanOrEqual(42);
  expect(response.headers['access-control-expose-headers']).toContain(
    'Retry-After'
  );
});
