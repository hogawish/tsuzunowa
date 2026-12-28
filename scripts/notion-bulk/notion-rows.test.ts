import assert from 'node:assert/strict';
import test from 'node:test';

import { dashed } from './notion-parents';
import {
  bindRows,
  cellAgrees,
  distinguishing,
  comparable,
  harvestRows,
  rowsFileSchema,
  type RowsFile,
} from './notion-rows';

const id = (digit: string) => digit.repeat(32);

test('reads a database page by page and renders only comparable columns', async () => {
  const calls: string[] = [];
  const page = (rowId: string, name: string, status: string) => ({
    id: rowId,
    properties: {
      名前: { type: 'title', title: [{ plain_text: name }] },
      状態: { type: 'select', select: { name: status } },
      // Written for display in a CSV, so never compared.
      実施日: { type: 'date', date: { start: '2026-05-25' } },
    },
  });
  const result = await harvestRows({
    databases: [id('a')],
    token: 'secret',
    spacingMs: 0,
    fetcher: async (url, init) => {
      calls.push(url);
      assert.equal(init.headers['notion-version'], '2022-06-28');
      if (!/\/query$/.test(url)) {
        assert.equal(init.method, 'GET');
        assert.equal(init.body, undefined);
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({
            properties: {
              名前: { type: 'title', title: {} },
              状態: {
                type: 'select',
                select: { options: [{ name: 'One' }, { name: 'Two' }] },
              },
              実施日: { type: 'date', date: {} },
            },
          }),
        };
      }
      assert.equal(init.method, 'POST');
      const first = calls.length === 2;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          results: first
            ? [page(id('1'), 'Twin', 'One')]
            : [page(id('2'), 'Twin', 'Two')],
          has_more: first,
          next_cursor: first ? 'next' : null,
        }),
      };
    },
  });
  assert.equal(calls.length, 3);
  assert.match(calls[0]!, /\/v1\/databases\/aaaaaaaa-aaaa-aaaa-aaaa-/);
  const database = result.databases[id('a')]!;
  assert.deepEqual(database.fields, {
    名前: { type: 'title' },
    状態: { type: 'select', options: ['One', 'Two'] },
    実施日: { type: 'date' },
  });
  const rows = database.rows;
  assert.deepEqual(
    rows.map(({ id: rowId, title, values }) => [rowId, title, values]),
    [
      [id('1'), 'Twin', { 名前: 'Twin', 状態: 'One' }],
      [id('2'), 'Twin', { 名前: 'Twin', 状態: 'Two' }],
    ]
  );
  assert.equal(comparable({ type: 'people', people: [] }), undefined);
});

test('a database the integration cannot read is recorded as missing', async () => {
  const result = await harvestRows({
    databases: [id('a')],
    token: 'secret',
    spacingMs: 0,
    fetcher: async () => ({
      ok: false,
      status: 404,
      headers: { get: () => null },
      json: async () => ({}),
    }),
  });
  assert.deepEqual(result.missing, [id('a')]);
  assert.deepEqual(result.databases, {});
});

test('a rejected later query does not save partial rows or stop the next database', async () => {
  const result = await harvestRows({
    databases: [id('a'), id('b')],
    token: 'secret',
    spacingMs: 0,
    fetcher: async (url, init) => {
      const query = url.endsWith('/query');
      const failed =
        query &&
        url.includes('aaaaaaaa') &&
        !!JSON.parse(init.body!).start_cursor;
      return {
        ok: !failed,
        status: failed ? 400 : 200,
        headers: { get: () => null },
        json: async () =>
          query
            ? {
                results: [{ id: id('1'), properties: {} }],
                has_more: url.includes('aaaaaaaa'),
                next_cursor: 'next',
              }
            : { properties: {} },
      };
    },
  });
  assert.deepEqual(result.missing, [id('a')]);
  assert.equal(result.databases[id('a')], undefined);
  assert.equal(result.databases[id('b')]?.rows.length, 1);
});

test('retries a broken paginated row read and keeps completed databases on resume', async () => {
  let attempts = 0;
  const requested: string[] = [];
  const saved: string[][] = [];
  const reply = (status: number, body: unknown) => ({
    ok: status === 200,
    status,
    headers: { get: () => null },
    json: async () => body,
  });
  const result = await harvestRows({
    databases: [id('a'), id('b')],
    token: 'secret',
    spacingMs: 0,
    resume: {
      format: 1,
      fetchedAt: '',
      databases: { [id('a')]: { fields: {}, marked: true, rows: [] } },
      missing: [id('b')],
    },
    save: async (file) => {
      saved.push(Object.keys(file.databases));
    },
    fetcher: async (url, init) => {
      requested.push(url);
      if (!url.endsWith('/query')) return reply(200, { properties: {} });
      const query = JSON.parse(init.body!);
      if (!query.start_cursor)
        return reply(200, {
          results: [{ id: id('1'), properties: {} }],
          has_more: true,
          next_cursor: 'next',
        });
      assert.equal(query.start_cursor, 'next');
      if (++attempts === 1) throw new Error('socket hang up');
      if (attempts === 2) return reply(502, {});
      if (attempts === 3)
        return {
          ...reply(200, {}),
          json: async () => {
            throw new Error('body terminated');
          },
        };
      return reply(200, {
        results: [{ id: id('2'), properties: {} }],
        has_more: false,
      });
    },
  });
  assert.equal(attempts, 4);
  assert(requested.every((url) => url.includes('bbbbbbbb-')));
  assert.deepEqual(result.missing, []);
  assert.deepEqual(
    result.databases[id('b')]!.rows.map((row) => row.id),
    [id('1'), id('2')]
  );
  assert.deepEqual(saved, [[id('a'), id('b')]]);
});

test('rows that read the same get one CSV row each, not none', () => {
  const rows = [
    { id: id('1'), title: 'Twin', values: { Name: 'Twin', Status: 'One' } },
    { id: id('2'), title: 'Twin', values: { Name: 'Twin', Status: 'Two' } },
    { id: id('3'), title: 'Same', values: { Name: 'Same', Status: 'One' } },
    { id: id('4'), title: 'Same', values: { Name: 'Same', Status: 'One' } },
  ];
  const csvRows = [
    { values: ['Twin', 'One'] },
    { values: ['Twin', 'Two'] },
    { values: ['Same', 'One'] },
    { values: ['Same', 'One'] },
  ];
  const { bound } = bindRows(rows, csvRows, ['Name', 'Status']);
  assert.equal(bound.get(id('1')), csvRows[0]);
  assert.equal(bound.get(id('2')), csvRows[1]);
  // Nothing in the export tells these two apart, so either reading is as
  // true as the other. Each takes one row, and neither takes the other's.
  assert.equal(bound.get(id('3')), csvRows[2]);
  assert.equal(bound.get(id('4')), csvRows[3]);
});

test('a row with no CSV row of its own is left unbound', () => {
  const rows = [
    { id: id('1'), title: 'Same', values: { Name: 'Same' } },
    { id: id('2'), title: 'Same', values: { Name: 'Same' } },
    { id: id('3'), title: 'Gone', values: { Name: 'Gone' } },
  ];
  const csvRows = [{ values: ['Same'] }];
  const { bound } = bindRows(rows, csvRows, ['Name']);
  assert.equal(bound.size, 1);
  assert.equal(bound.get(id('1')), csvRows[0]);
  assert.equal(bound.get(id('2')), undefined);
  assert.equal(bound.get(id('3')), undefined);
});

test('requires actual shared columns, one source ID per row, and exact cell boundaries', () => {
  const one = { id: id('1'), title: 'x', values: { A: 'x', B: 'y\u0001z' } };
  assert.equal(
    bindRows([one], [{ values: ['whatever'] }], ['Missing']).bound.size,
    0
  );
  assert.equal(bindRows([one], [{ values: ['x'] }], ['A', 'A']).bound.size, 0);
  assert.equal(
    bindRows([one], [{ values: ['x', 'y\u0001z'] }], ['A', 'B']).bound.size,
    1
  );
  assert.equal(
    bindRows([one], [{ values: ['x\u0001y', 'z'] }], ['A', 'B']).bound.size,
    0
  );
  assert.equal(
    bindRows(
      [one, { ...one, values: { A: 'other', B: 'z' } }],
      [{ values: ['x', 'y\u0001z'] }],
      ['A', 'B']
    ).bound.size,
    0
  );
});

test('a database read by an earlier run is kept when this run does not ask about it', async () => {
  const reply = (body: unknown) => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => body,
  });
  const result = await harvestRows({
    databases: [id('b')],
    token: 'secret',
    spacingMs: 0,
    // Reaching every database takes several runs, each asking about a
    // different set. Keeping only the set in hand would throw away the
    // reading the earlier runs paid for.
    resume: {
      format: 1,
      fetchedAt: '',
      databases: { [id('a')]: { fields: {}, marked: true, rows: [] } },
      missing: [id('c')],
    },
    fetcher: async (url: string) =>
      url.endsWith('/query')
        ? reply({ results: [], has_more: false, next_cursor: null })
        : reply({ properties: {} }),
  });
  assert.deepEqual(Object.keys(result.databases).sort(), [id('a'), id('b')]);
  assert.deepEqual(result.missing, [id('c')]);
});

test('a CSV cell is read as agreeing with a mark, never rewritten to match it', () => {
  const page = 'a'.repeat(32);
  const other = 'b'.repeat(32);
  assert.equal(
    distinguishing({ type: 'relation', relation: [{ id: page }] }),
    'ids:' + page
  );
  // A CSV writes a relation as a title and a link; the link carries the ID.
  assert(
    cellAgrees(
      'ids:' + page,
      'Some title (https://app.notion.com/p/' + page + ')'
    )
  );
  assert(
    !cellAgrees(
      'ids:' + page,
      'Some title (https://app.notion.com/p/' + other + ')'
    )
  );
  assert(!cellAgrees('ids:' + page, ''));
  // The link is a path, so the folders above the page put their own IDs in
  // the cell as well. They are not a reason to call the cell a mismatch.
  assert(
    cellAgrees(
      'ids:' + page,
      'A title (../' + other + '/Some%20page%20' + page + '.html)'
    )
  );

  assert.equal(
    distinguishing({
      type: 'date',
      date: { start: '2024-12-11T14:30:00.000+09:00' },
    }),
    'days:2024-12-11'
  );
  // The same day, in each wording an export may choose.
  for (const written of [
    'December 11, 2024 2:30 PM',
    'December 11, 2024 2:30 PM (GMT+9)',
    '2024/12/11',
    '11/12/2024',
  ])
    assert(cellAgrees('days:2024-12-11', written), written);
  assert(!cellAgrees('days:2024-12-11', 'December 12, 2024'));
  for (const type of ['created_time', 'last_edited_time'])
    assert.equal(
      distinguishing({ type, [type]: '2024-12-11T23:30:00Z' }),
      undefined
    );

  assert.equal(
    distinguishing({ type: 'checkbox', checkbox: true }),
    'checked:y'
  );
  assert(cellAgrees('checked:y', 'Yes'));
  assert(!cellAgrees('checked:y', 'No'));

  assert.equal(
    distinguishing({
      type: 'people',
      people: [{ name: 'Ada' }, { name: 'Bo' }],
    }),
    'names:Ada|Bo'
  );
  assert(cellAgrees('names:Ada|Bo', 'Bo, Ada'));
  assert(!cellAgrees('names:Ada|Bo', 'Ada'));

  // Nothing in the API checks what a CSV shows for these, so they get no mark.
  assert.equal(
    distinguishing({ type: 'formula', formula: { string: 'x' } }),
    undefined
  );
  assert.equal(distinguishing({ type: 'rollup', rollup: {} }), undefined);
  assert.equal(distinguishing({ type: 'button', button: {} }), undefined);

  // An empty mark asks only that the cell be empty as well.
  assert(cellAgrees('names:', ''));
  assert(!cellAgrees('names:', 'Ada'));
});

test('a mark separates rows the text alone leaves together', () => {
  const rows = [
    {
      id: id('1'),
      title: 'Same',
      values: { Name: 'Same' },
      marks: { Due: 'days:2024-01-02' },
    },
    {
      id: id('2'),
      title: 'Same',
      values: { Name: 'Same' },
      marks: { Due: 'days:2024-03-04' },
    },
  ];
  const csvRows = [
    { values: ['Same', 'March 4, 2024'] },
    { values: ['Same', 'January 2, 2024'] },
  ];
  const { bound } = bindRows(rows, csvRows, ['Name', 'Due']);
  assert.equal(bound.get(id('1')), csvRows[1]);
  assert.equal(bound.get(id('2')), csvRows[0]);
});

test('a candidate the marks contradict is passed over, not taken first', () => {
  const rows = [
    {
      id: id('1'),
      title: 'Same',
      values: { Name: 'Same' },
      marks: { Due: 'days:2024-03-04' },
    },
  ];
  // Three rows read alike, and the marks rule out only the first. Narrowing
  // to two is still better ground than taking whichever came first.
  const csvRows = [
    { values: ['Same', 'January 2, 2024'] },
    { values: ['Same', 'March 4, 2024'] },
    { values: ['Same', 'March 4, 2024'] },
  ];
  const { bound, settled } = bindRows(rows, csvRows, ['Name', 'Due']);
  assert.equal(bound.get(id('1')), csvRows[1]);
  assert.equal(settled.get(id('1')), 'order');
});

test('how each row came by its CSV row is reported', () => {
  const rows = [
    { id: id('1'), title: 'Alone', values: { Name: 'Alone' } },
    {
      id: id('2'),
      title: 'Same',
      values: { Name: 'Same' },
      marks: { Due: 'days:2024-03-04' },
    },
    {
      id: id('3'),
      title: 'Same',
      values: { Name: 'Same' },
      marks: { Due: 'days:2030-01-01' },
    },
  ];
  const csvRows = [
    { values: ['Alone', ''] },
    { values: ['Same', 'March 4, 2024'] },
    { values: ['Same', 'January 2, 2024'] },
  ];
  const { bound, settled } = bindRows(rows, csvRows, ['Name', 'Due']);
  // One CSV row carried the text; the marks picked out one of two; and the
  // last row's mark agreed with neither, so its body must stay unpaired.
  assert.equal(settled.get(id('1')), 'alone');
  assert.equal(settled.get(id('2')), 'mark');
  assert.equal(settled.get(id('3')), undefined);
  assert.equal(bound.get(id('2')), csvRows[1]);
  assert.equal(bound.get(id('3')), undefined);
});

test('compatible assignments do not change when a broad candidate competes with a narrow one', () => {
  const rows = [
    { id: id('1'), title: 'Same', values: { Name: 'Same' } },
    {
      id: id('2'),
      title: 'Same',
      values: { Name: 'Same' },
      marks: { Due: 'days:2024-03-04' },
    },
    {
      id: id('3'),
      title: 'Same',
      values: { Name: 'Same' },
      marks: { Due: 'days:2030-01-01' },
    },
  ];
  const a = { values: ['Same', 'March 4, 2024'] };
  const b = { values: ['Same', 'January 2, 2024'] };
  for (const csvRows of [
    [a, b],
    [b, a],
  ]) {
    const { bound } = bindRows(rows, csvRows, ['Name', 'Due']);
    assert.equal(bound.get(id('1')), b);
    assert.equal(bound.get(id('2')), a);
    assert.equal(bound.has(id('3')), false);
  }
});

test('rows no mark can separate still take one CSV row each', () => {
  const marks = { Due: 'days:2024-01-02' };
  const rows = [
    { id: id('1'), title: 'Same', values: { Name: 'Same' }, marks },
    { id: id('2'), title: 'Same', values: { Name: 'Same' }, marks },
  ];
  const csvRows = [
    { values: ['Same', 'January 2, 2024'] },
    { values: ['Same', 'January 2, 2024'] },
  ];
  const { bound } = bindRows(rows, csvRows, ['Name', 'Due']);
  assert.equal(bound.get(id('1')), csvRows[0]);
  assert.equal(bound.get(id('2')), csvRows[1]);
});

test('a database wanted only for its columns costs one call and no page of rows', async () => {
  const calls: string[] = [];
  const result = await harvestRows({
    databases: [],
    schemas: [id('a'), id('b')],
    token: 'secret',
    spacingMs: 0,
    // An earlier run already answered for one of them, with its rows.
    resume: {
      format: 1,
      fetchedAt: '2026-01-01T00:00:00.000Z',
      databases: {
        [id('b')]: {
          fields: { Stage: { type: 'select' } },
          marked: true,
          rows: [],
        },
      },
      missing: [],
    },
    fetcher: async (url, init) => {
      calls.push(url);
      assert.equal(init.method, 'GET');
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          properties: {
            Link: { type: 'url', url: {} },
            Stage: {
              type: 'select',
              select: { options: [{ name: 'To do' }, { name: 'Done' }] },
            },
          },
        }),
      };
    },
  });
  // The schema, and nothing else: no query, and nothing already answered.
  assert.deepEqual(calls, [
    `https://api.notion.com/v1/databases/${dashed(id('a'))}`,
  ]);
  const read = result.databases[id('a')]!;
  assert.deepEqual(
    { ...read.fields },
    {
      Link: { type: 'url' },
      Stage: { type: 'select', options: ['To do', 'Done'] },
    }
  );
  assert.deepEqual(read.rows, []);
  // Not marked, so a later run that needs this one's rows still reads them.
  assert.equal(read.marked, undefined);
  assert.deepEqual(result.missing, []);
});

test('a database read before its formulas were kept is asked for its columns again', async () => {
  const calls: string[] = [];
  const row = { id: id('d'), title: 'One', values: { Name: 'One' } };
  const before = (fields: object, database?: string) => ({
    fields: { Name: { type: 'title' }, ...fields },
    marked: true,
    ...(database && { database }),
    rows: [row],
  });
  const kept = { type: 'formula', expression: '1 + 1' };
  const run = (databases: RowsFile['databases']) =>
    harvestRows({
      databases: [id('a'), id('b'), id('c')],
      token: 'secret',
      spacingMs: 0,
      resume: {
        format: 1,
        fetchedAt: '2026-01-01T00:00:00.000Z',
        databases,
        missing: [],
      },
      fetcher: async (url, init) => {
        calls.push(url);
        assert.equal(init.method, 'GET');
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({
            properties: {
              Name: { id: 'title', type: 'title', title: {} },
              Twice: {
                id: 'x%3Ay',
                type: 'formula',
                formula: { expression: 'prop("Total") * 2' },
              },
              Total: {
                id: 'zz',
                type: 'rollup',
                rollup: {
                  relation_property_name: 'Tasks',
                  rollup_property_name: 'Hours',
                  function: 'sum',
                },
              },
            },
          }),
        };
      },
    });
  const result = await run({
    [id('a')]: before({ Twice: { type: 'formula' } }),
    [id('b')]: before({ Twice: kept }),
    // One table of a database that has several, and one nobody asked about.
    [id('e')]: before({ Total: { type: 'rollup' } }, id('c')),
    [id('f')]: before({ Twice: { type: 'formula' } }),
  });
  assert.deepEqual(calls, [
    `https://api.notion.com/v1/databases/${dashed(id('a'))}`,
    `https://api.notion.com/v1/data_sources/${dashed(id('e'))}`,
  ]);
  const read = result.databases[id('a')]!;
  assert.deepEqual(
    { ...read.fields },
    {
      Name: { type: 'title', id: 'title' },
      Twice: {
        type: 'formula',
        expression: 'prop("Total") * 2',
        id: 'x%3Ay',
      },
      Total: {
        type: 'rollup',
        rollup: { relation: 'Tasks', target: 'Hours', function: 'sum' },
        id: 'zz',
      },
    }
  );
  assert.deepEqual(read.rows, [row]);
  assert.equal(result.databases[id('e')]!.database, id('c'));
  assert.deepEqual(result.databases[id('b')]!.fields.Twice, kept);
  rowsFileSchema.parse(JSON.parse(JSON.stringify(result)));

  calls.length = 0;
  await run(result.databases);
  assert.deepEqual(calls, []);
});

test('a database that cannot be read for its columns is reported, not retried', async () => {
  let calls = 0;
  const result = await harvestRows({
    databases: [],
    schemas: [id('c')],
    token: 'secret',
    spacingMs: 0,
    fetcher: async () => {
      calls++;
      return {
        ok: false,
        status: 404,
        headers: { get: () => null },
        json: async () => ({}),
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.databases[id('c')], undefined);
  assert.deepEqual(result.missing, [id('c')]);
});

test('a database read only for its columns is not taken for an empty one', async () => {
  const answer = (url: string) => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () =>
      /\/query$/.test(url)
        ? { results: [], has_more: false, next_cursor: null }
        : { properties: { Name: { type: 'title' } } },
  });
  const read = await harvestRows({
    databases: [],
    schemas: [id('a')],
    token: 'secret',
    spacingMs: 0,
    fetcher: async (url: string) => answer(url) as never,
  });
  const entry = read.databases[id('a')]!;
  assert.equal(entry.rows.length, 0);
  // The claim that says so, which every reader of the rows has to honour.
  assert.equal(entry.schemaOnly, true);
  // An entry whose rows were read carries no such claim, even with none.
  const rowsRead = await harvestRows({
    databases: [id('a')],
    token: 'secret',
    spacingMs: 0,
    fetcher: async (url: string) => answer(url) as never,
  });
  assert.equal(rowsRead.databases[id('a')]!.rows.length, 0);
  assert.equal(rowsRead.databases[id('a')]!.schemaOnly, undefined);
});
