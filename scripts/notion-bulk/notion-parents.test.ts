import assert from 'node:assert/strict';
import test from 'node:test';

import { harvestParents, resolveParents, type Fetcher } from './notion-parents';

const id = (digit: string) => digit.repeat(32);

const reply = (status: number, body: unknown, retryAfter?: string) => ({
  status,
  headers: { get: (name: string) => (name === 'retry-after' ? (retryAfter ?? null) : null) },
  json: async () => body,
});

test('reads parents, retries a rate limit and records what it cannot see', async () => {
  const calls: string[] = [];
  let limited = false;
  const fetcher: Fetcher = async (url, init) => {
    calls.push(url);
    assert.equal(init.headers['notion-version'], '2022-06-28');
    assert.equal(init.headers.authorization, 'Bearer secret');
    if (url.includes('/databases/')) return reply(200, { parent: { type: 'workspace', workspace: true } });
    if (url.includes(id('2').slice(0, 8)) && !limited) {
      limited = true;
      return reply(429, {}, '0');
    }
    if (url.includes(id('3').slice(0, 8))) return reply(404, {});
    return reply(200, { parent: { type: 'page_id', page_id: id('9') } });
  };
  const result = await harvestParents({
    items: [
      { id: id('1'), kind: 'database' },
      { id: id('2'), kind: 'page' },
      { id: id('3'), kind: 'page' },
    ],
    token: 'secret',
    fetcher,
    spacingMs: 0,
  });
  assert.deepEqual(result.parents[id('1')], { parent: null, kind: 'page' });
  assert.deepEqual(result.parents[id('2')], { parent: id('9'), kind: 'page' });
  assert.deepEqual(result.missing, [id('3')]);
  // The rate-limited page is asked twice, the others once.
  assert.equal(calls.length, 4);
});

test('a chain is followed only to something the archive holds', () => {
  const file = {
    format: 1 as const,
    fetchedAt: '',
    parents: {
      [id('1')]: { parent: id('2'), kind: 'page' as const },
      [id('2')]: { parent: id('3'), kind: 'page' as const },
      [id('4')]: { parent: null, kind: 'page' as const },
    },
    missing: [],
  };
  const resolved = resolveParents(file, new Set([id('3')]));
  assert.equal(resolved.get(id('1')), id('3'));
  assert.equal(resolved.get(id('2')), id('3'));
  assert.equal(resolved.has(id('4')), false);
});
