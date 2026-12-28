import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import { config } from '@colanode/server/lib/config';
import { trustedProxiesConfigSchema } from '@colanode/server/lib/config/trusted-proxies';

import { buildTestApp } from '../helpers/app';

const originalProxies = config.trustedProxies;
const originalLimit = config.rateLimits.authIp;
let app: ReturnType<typeof buildTestApp> | undefined;

afterEach(async () => {
  config.trustedProxies = originalProxies;
  config.rateLimits.authIp = originalLimit;
  await app?.close();
  app = undefined;
});

const readAddress = async (
  remoteAddress: string,
  headers: Record<string, string>
) => {
  const response = await app!.inject({
    url: '/config',
    remoteAddress,
    headers,
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { ip: string }).ip;
};

describe('client address', () => {
  it('uses the peer address when the peer is not a configured proxy', async () => {
    config.trustedProxies = ['192.0.2.10'];
    app = buildTestApp();
    const headers = {
      'x-forwarded-for': '203.0.113.5',
      'cf-connecting-ip': '203.0.113.6',
    };
    expect(await readAddress('198.51.100.7', headers)).toBe('198.51.100.7');
  });

  it('uses the address added by a configured proxy, not one sent through it', async () => {
    config.trustedProxies = ['192.0.2.0/24'];
    app = buildTestApp();
    const headers = {
      'x-forwarded-for': '203.0.113.99, 203.0.113.5',
      'cf-connecting-ip': '203.0.113.6',
    };
    expect(await readAddress('192.0.2.10', headers)).toBe('203.0.113.5');
    expect(await readAddress('::ffff:192.0.2.10', headers)).toBe('203.0.113.5');
  });

  it('trusts no proxy for an empty list', async () => {
    config.trustedProxies = [];
    app = buildTestApp();
    const headers = { 'x-forwarded-for': '203.0.113.5' };
    expect(await readAddress('192.0.2.10', headers)).toBe('192.0.2.10');
  });

  it('keeps separating people behind a proxy when the setting is left out', async () => {
    config.trustedProxies = undefined;
    app = buildTestApp();
    const read = (ip: string) =>
      readAddress('192.0.2.10', { 'x-forwarded-for': ip });
    expect(await read('203.0.113.5')).toBe('203.0.113.5');
    expect(await read('203.0.113.6')).toBe('203.0.113.6');
  });

  it('counts simultaneous sign-in attempts from one peer together', async () => {
    config.trustedProxies = ['192.0.2.10'];
    config.rateLimits.authIp = { limit: 5, window: 60 };
    app = buildTestApp();
    const attempt = (index: number, remoteAddress: string) =>
      app!.inject({
        method: 'POST',
        url: '/client/v1/auth/email/login',
        remoteAddress,
        headers: { 'x-forwarded-for': `203.0.113.${index + 1}` },
        payload: {
          email: `${randomUUID()}@example.com`,
          password: 'Wrong123!',
        },
      });
    const run = async (remoteAddress: string) =>
      (
        await Promise.all(
          Array.from({ length: 12 }, (_, i) => attempt(i, remoteAddress))
        )
      ).filter((response) => response.statusCode === 429);

    expect(await run('198.51.100.20')).toHaveLength(7);
    expect(await run('192.0.2.10')).toHaveLength(0);
  });
});

it('accepts only addresses and ranges', () => {
  const valid = ['192.0.2.1', '192.0.2.0/24', '2001:db8::/32'];
  expect(trustedProxiesConfigSchema.parse(valid)).toEqual(valid);
  expect(trustedProxiesConfigSchema.parse(undefined)).toBeUndefined();
  for (const value of ['proxy', '192.0.2.0/33', '0.0.0.0/0', '192.0.2.1/', ''])
    expect(trustedProxiesConfigSchema.safeParse([value]).success).toBe(false);
});
