import assert from 'node:assert/strict';
import test from 'node:test';

import { placeDataSources } from './data-sources';
import { harvestRows, rowsFileSchema, type RowsFile } from './notion-rows';
import type { NotionParent } from './plan';

const id = (digit: string) => digit.repeat(32);
const plain = (url: string) => url.replaceAll('-', '');
const reply = (status: number, body: unknown) => ({
  ok: status === 200,
  status,
  headers: { get: () => null },
  json: async () => body,
});
const row = (digit: string, name: string) => ({
  id: id(digit),
  properties: { Name: { type: 'title', title: [{ plain_text: name }] } },
});

/** A database of two tables, as Notion answers for it. */
const answer =
  (calls: string[], unreadable = false) =>
  async (
    url: string,
    init: { headers: Record<string, string>; body?: string }
  ) => {
    const path = plain(new URL(url).pathname);
    const version = init.headers['notion-version'];
    calls.push(version + ' ' + path);
    if (path === '/v1/databases/' + id('a'))
      return version === '2022-06-28'
        ? reply(400, { code: 'validation_error' })
        : reply(200, {
            data_sources: [
              { id: id('b'), name: 'Open' },
              { id: id('c'), name: 'Closed' },
            ],
          });
    if (unreadable && path.includes(id('c'))) return reply(404, {});
    if (!path.endsWith('/query'))
      return reply(200, { properties: { Name: { type: 'title' } } });
    if (path.includes(id('c')))
      return reply(200, { results: [row('3', 'Three')], has_more: false });
    const next = JSON.parse(init.body!).start_cursor;
    return reply(200, {
      results: [next ? row('2', 'Two') : row('1', 'One')],
      has_more: !next,
      next_cursor: next ? null : 'next',
    });
  };

test('a database of several tables is read table by table', async () => {
  const calls: string[] = [];
  const read = await harvestRows({
    databases: [id('a')],
    token: 'secret',
    spacingMs: 0,
    // An earlier run could not read it.
    resume: { format: 1, fetchedAt: '', databases: {}, missing: [id('a')] },
    fetcher: answer(calls) as never,
  });
  assert.deepEqual(read.missing, []);
  assert.deepEqual(
    Object.entries(read.databases).map(([key, source]) => [
      key,
      source.database,
      source.name,
      source.rows.map(({ title }) => title),
    ]),
    [
      [id('b'), id('a'), 'Open', ['One', 'Two']],
      [id('c'), id('a'), 'Closed', ['Three']],
    ]
  );
  assert(calls.slice(1).every((call) => call.startsWith('2025-09-03 ')));
  rowsFileSchema.parse(JSON.parse(JSON.stringify(read)));

  // What was read once is not asked for again.
  const before = calls.length;
  await harvestRows({
    databases: [id('a')],
    token: 'secret',
    spacingMs: 0,
    resume: read,
    fetcher: answer(calls) as never,
  });
  assert.equal(calls.length, before);
});

test('a database with one table that cannot be read stays unread', async () => {
  const read = await harvestRows({
    databases: [id('a')],
    token: 'secret',
    spacingMs: 0,
    fetcher: answer([], true) as never,
  });
  assert.deepEqual(read.missing, [id('a')]);
  assert.deepEqual(read.databases, {});
});

const rows = (names: string[]): RowsFile => ({
  format: 1,
  fetchedAt: '',
  missing: [],
  databases: Object.fromEntries(
    ['b', 'c'].map((key, index) => [
      id(key),
      {
        fields: {},
        marked: true,
        database: id('a'),
        name: names[index]!,
        rows: [{ id: id(String(index + 1)), title: '', values: {} }],
      },
    ])
  ),
});
const parents = new Map<string, NotionParent>(
  ['1', '2'].map((key) => [id(key), { parent: id('a'), kind: 'database' }])
);
const csv = (name: string, own: string) =>
  `Home/${id('a')}_${name} ${id(own)}_all.csv`;
const owners = (placed: ReturnType<typeof placeDataSources>) =>
  ['1', '2'].map((key) => placed.notionParents!.get(id(key))!.parent);

test('a row is given the table it was read with', () => {
  // By the ID of the table, whatever the CSV is called.
  const byId = placeDataSources(
    [csv('Old name', 'b'), csv('Closed', 'c')],
    rows(['Open', 'Closed']),
    parents
  );
  assert.deepEqual(owners(byId), [id('b'), id('c')]);

  // By its name, where the CSV carries another ID.
  const byName = placeDataSources(
    [csv('Open', 'e'), csv('Closed', 'f')],
    rows(['Open', 'Closed']),
    parents
  );
  assert.deepEqual(owners(byName), [id('e'), id('f')]);
  assert.deepEqual(Object.keys(byName.notionRows!.databases).sort(), [
    id('e'),
    id('f'),
  ]);
  assert.equal(parents.get(id('1'))!.parent, id('a'));
});

test('two tables of one name are not told apart by it', () => {
  const placed = placeDataSources(
    [csv('Open', 'e')],
    rows(['Open', 'Open']),
    parents
  );
  assert.deepEqual(owners(placed), [id('a'), id('a')]);
});
