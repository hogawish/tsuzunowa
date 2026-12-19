import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveHarvestCheckpoint } from './checkpoint';

import {
  notionFoldedIds,
  notionId,
} from '../../packages/ui/src/lib/notion-import-html';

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

test('reuses successful results and rechecks previously missing parents', async () => {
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
  // A newly shared page may be reachable now. The successful read is reused.
  assert.equal(asked.length, 2);
  assert.ok(asked[0]?.includes(id('2').slice(0, 8)));
  assert.ok(asked[1]?.includes(id('3').slice(0, 8)));
  assert.deepEqual(result.parents[id('1')], { parent: id('9'), kind: 'page' });
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.parents[id('2')], { parent: null, kind: 'page' });
  assert.deepEqual(result.parents[id('3')], { parent: null, kind: 'page' });
  // What it had was written down before the run ended.
  assert.deepEqual(saved, [2, 3]);
});

test('retries a failed JSON body and saves recent successes on terminal failure', async () => {
  let attempts = 0;
  const saved: string[][] = [];
  await assert.rejects(
    harvestParents({
      items: [
        { id: id('1'), kind: 'page' },
        { id: id('2'), kind: 'page' },
      ],
      token: 'secret',
      spacingMs: 0,
      save: async (file) => {
        saved.push(Object.keys(file.parents));
      },
      fetcher: async (url) => {
        if (url.includes(id('2').slice(0, 8))) return reply(401, {});
        if (++attempts === 1)
          return {
            ...reply(200, {}),
            json: async () => {
              throw new Error('response terminated');
            },
          };
        return reply(200, { parent: { type: 'workspace', workspace: true } });
      },
    }),
    /Notion returned 401/
  );
  assert.equal(attempts, 2);
  assert.deepEqual(saved, [[id('1')]]);
});

test('harvest checkpoint replacement keeps the previous valid file on failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tsuzunowa-harvest-'));
  const path = join(directory, 'notion-parents.json');
  try {
    await saveHarvestCheckpoint(path, { progress: 1 });
    await assert.rejects(saveHarvestCheckpoint(path, undefined));
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { progress: 1 });
    await saveHarvestCheckpoint(path, { progress: 2 });
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { progress: 2 });
    assert.deepEqual(await readdir(directory), ['notion-parents.json']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('an owner folded into another name is asked about, as a page then a database', async () => {
  // Notion folds owners into a child's file name when the path grows long:
  // "Owner <id>_Child <id>.csv". The owner has no file, so only the name
  // says it exists.
  const owner = 'a'.repeat(32);
  const child = 'b'.repeat(32);
  const stemmed = `Untitled ${owner}_CutList ${child}`;
  assert.deepEqual(notionFoldedIds(stemmed), [owner]);
  assert.equal(notionId(stemmed), child);

  const asked: string[] = [];
  const harvested = await harvestParents({
    items: [{ id: owner, kind: 'unknown' }],
    token: 'token',
    spacingMs: 0,
    fetcher: (async (url: string) => {
      asked.push(new URL(url).pathname);
      // Notion has no page by that id; it is a database.
      if (url.includes('/pages/'))
        return {
          status: 404,
          headers: { get: () => null },
          json: async () => ({}),
        };
      return {
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          parent: { type: 'page_id', page_id: 'c'.repeat(32) },
        }),
      };
    }) as never,
  });

  assert.deepEqual(
    asked.map((path) => path.split('/')[2]),
    ['pages', 'databases'],
    'the page is tried first, the database only when there is no page'
  );
  assert.deepEqual(harvested.parents[owner], {
    parent: 'c'.repeat(32),
    kind: 'page',
  });
  assert.deepEqual(harvested.missing, []);
});

test('an item whose kind is known is asked about once', async () => {
  const asked: string[] = [];
  await harvestParents({
    items: [{ id: 'd'.repeat(32), kind: 'page' }],
    token: 'token',
    spacingMs: 0,
    fetcher: (async (url: string) => {
      asked.push(url);
      return {
        status: 404,
        headers: { get: () => null },
        json: async () => ({}),
      };
    }) as never,
  });
  assert.equal(
    asked.length,
    1,
    'a known page is not also looked up as a database'
  );
});

test('a name with one id folds nothing', () => {
  assert.deepEqual(notionFoldedIds(`Page ${'e'.repeat(32)}`), []);
  assert.deepEqual(notionFoldedIds('No id at all'), []);
});

test('a 400 about one id does not throw away the whole harvest', async () => {
  // Notion answers 400 when an id names something other than what was
  // asked for. Losing an hour of reading to one such id is not acceptable.
  const bad = 'f'.repeat(32);
  const good = '9'.repeat(32);
  const harvested = await harvestParents({
    items: [
      { id: bad, kind: 'page' },
      { id: good, kind: 'page' },
    ],
    token: 'token',
    spacingMs: 0,
    fetcher: (async (url: string) => {
      // The URL carries the dashed form of the id.
      if (url.includes('ffffffff'))
        return {
          status: 400,
          headers: { get: () => null },
          json: async () => ({}),
        };
      return {
        status: 200,
        headers: { get: () => null },
        json: async () => ({ parent: { type: 'workspace', workspace: true } }),
      };
    }) as never,
  });
  assert.deepEqual(harvested.missing, [bad], 'the refused id is recorded');
  assert.deepEqual(
    harvested.parents[good],
    { parent: null, kind: 'page' },
    'the reading carries on past it'
  );
});
