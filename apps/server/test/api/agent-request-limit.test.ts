import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { database } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import { inTurnOfKey } from '@colanode/server/lib/agent-requests';
import { config } from '@colanode/server/lib/config';

import { seedAgent } from '../helpers/agent';
import { buildTestApp } from '../helpers/app';
import { buildAuthHeader } from '../helpers/seed';

const LIMIT = 5;
const app = buildTestApp();
afterAll(() => app.close());

let agent: Awaited<ReturnType<typeof seedAgent>>;
let keys: string[];
beforeAll(async () => {
  agent = await seedAgent(app, '127.24');
  keys = [];
  for (let index = 0; index < 4; index++)
    keys.push(await agent.issueToken({ [agent.space]: 'read' }));
  config.rateLimits.deviceApi = { limit: LIMIT, window: 60 };
});

let address: string;
let next = 0;
beforeEach(() => {
  address = `198.51.100.${++next}`;
});

const ask = (token?: string, from = address) =>
  app.inject({
    method: 'GET',
    url: '/agent/v1/session',
    headers: token ? buildAuthHeader(token) : {},
    remoteAddress: from,
  });
const statuses = async (token: string | undefined, count: number) => {
  const answers = [];
  for (let index = 0; index < count; index++)
    answers.push((await ask(token)).statusCode);
  return answers;
};
const wrong = (token: string) =>
  token.slice(0, -43) + (token.endsWith('A') ? 'B' : 'A').repeat(43);

it('gives each key its own requests at one address', async () => {
  const [busy, quiet] = keys as [string, string];
  // The first one was counted against the address, as nobody knew the key yet.
  expect(await statuses(busy, LIMIT + 2)).toEqual([
    ...Array(LIMIT + 1).fill(200),
    429,
  ]);
  expect(await statuses(quiet, LIMIT)).toEqual(Array(LIMIT).fill(200));
  // Another address does not give a key more.
  const refused = await ask(busy, '198.51.100.250');
  expect(refused.statusCode).toBe(429);
  const wait = Number(refused.headers['retry-after']);
  expect(wait).toBeGreaterThan(0);
  expect(wait).toBeLessThanOrEqual(60);
});

it('counts guesses by address, and not against the real key', async () => {
  const real = keys[2]!;
  expect((await ask(real, '198.51.100.251')).statusCode).toBe(200);
  expect(await statuses(wrong(real), LIMIT + 1)).toEqual([
    ...Array(LIMIT).fill(403),
    429,
  ]);
  // Neither another ID nor no key at all gets around it.
  expect(await statuses(undefined, 1)).toEqual([429]);
  expect(await statuses(wrong(keys[3]!), 1)).toEqual([429]);
  // The real key goes on, even from there.
  expect(await statuses(real, LIMIT)).toEqual(Array(LIMIT).fill(200));
});

it('counts a revoked key by address again', async () => {
  const token = keys[3]!;
  expect(await statuses(token, 1)).toEqual([200]);
  const id = token.slice('tzn_agent_'.length).split('.')[0]!;
  expect(await redis.keys(`ak:${id}:*`)).toHaveLength(1);
  await database
    .updateTable('agent_keys')
    .set({ revoked_at: new Date() })
    .where('id', '=', id)
    .execute();
  // One request finds out. One was counted by address before it was revoked.
  expect(await statuses(token, LIMIT + 1)).toEqual([
    ...Array(LIMIT).fill(403),
    429,
  ]);
  expect(await redis.keys(`ak:${id}:*`)).toEqual([]);
});

it('runs large requests one by one for a key, and three in all', async () => {
  const active = new Map<number, number>();
  let most = 0;
  const run = (key: number) =>
    inTurnOfKey(`Bearer ${keys[key]}`, async () => {
      active.set(key, (active.get(key) ?? 0) + 1);
      expect(active.get(key)).toBe(1);
      most = Math.max(most, [...active.values()].filter(Boolean).length);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active.set(key, 0);
      if (key === 1) throw new Error('failed');
      return key;
    });
  const order = [0, 0, 0, 1, 1, 2, 3, 3];
  const results = await Promise.allSettled(order.map(run));
  // A request that fails gives up its place.
  expect(results.map((result) => result.status)).toEqual(
    order.map((key) => (key === 1 ? 'rejected' : 'fulfilled'))
  );
  expect(most).toBe(3);
});
