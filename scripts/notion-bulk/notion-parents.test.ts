import assert from 'node:assert/strict';
import test from 'node:test';

import { harvestParents, resolveParents, type Fetcher } from './notion-parents';

const id = (digit: string) => digit.repeat(32);

const reply = (status: number, body: unknown, retryAfter?: string) => ({
  status,
  headers: {
    get: (name: string) =>
      name === 'retry-after' ? (retryAfter ?? null) : null,
  },
  json: async () => body,
});

test('reads parents, retries a rate limit and records what it cannot see', async () => {
  const calls: string[] = [];
  let limited = false;
  const fetcher: Fetcher = async (url, init) => {
    calls.push(url);
    assert.equal(init.headers['notion-version'], '2022-06-28');
    assert.equal(init.headers.authorization, 'Bearer secret');
    if (url.includes('/databases/'))
      return reply(200, { parent: { type: 'workspace', workspace: true } });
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

test('waits out a bad moment at Notion instead of ending the run', async () => {
  const asked: string[] = [];
  let served = false;
  let dropped = false;
  const fetcher: Fetcher = async (url) => {
    asked.push(url);
    if (url.includes(id('1').slice(0, 8)) && !served) {
      served = true;
      return reply(502, {});
    }
    if (url.includes(id('2').slice(0, 8)) && !dropped) {
      dropped = true;
      throw new Error('socket hang up');
    }
    return reply(200, { parent: { type: 'page_id', page_id: id('9') } });
  };
  const result = await harvestParents({
    items: [
      { id: id('1'), kind: 'page' },
      { id: id('2'), kind: 'page' },
    ],
    token: 'secret',
    fetcher,
    spacingMs: 0,
  });
  // Both answers are there, and neither item was given up on.
  assert.deepEqual(result.parents[id('1')], { parent: id('9'), kind: 'page' });
  assert.deepEqual(result.parents[id('2')], { parent: id('9'), kind: 'page' });
  assert.deepEqual(result.missing, []);
  assert.equal(asked.length, 4);
});

test('asks only for what an interrupted run had not reached', async () => {
  const asked: string[] = [];
  const fetcher: Fetcher = async (url) => {
    asked.push(url);
    return reply(200, { parent: { type: 'workspace', workspace: true } });
  };
  const saved: number[] = [];
  const result = await harvestParents({
    items: [
      { id: id('1'), kind: 'page' },
      { id: id('2'), kind: 'page' },
      { id: id('3'), kind: 'page' },
    ],
    token: 'secret',
    fetcher,
    spacingMs: 0,
    saveEvery: 1,
    save: async (file) => {
      saved.push(Object.keys(file.parents).length + file.missing.length);
    },
    resume: {
      format: 1,
      fetchedAt: '',
      parents: { [id('1')]: { parent: id('9'), kind: 'page' } },
      missing: [id('2')],
    },
  });
  // The two already answered are kept as they were; only the third is asked.
  assert.equal(asked.length, 1);
  assert.ok(asked[0]?.includes(id('3').slice(0, 8)));
  assert.deepEqual(result.parents[id('1')], { parent: id('9'), kind: 'page' });
  assert.deepEqual(result.missing, [id('2')]);
  assert.deepEqual(result.parents[id('3')], { parent: null, kind: 'page' });
  // What it had was written down before the run ended.
  assert.deepEqual(saved, [3]);
});
