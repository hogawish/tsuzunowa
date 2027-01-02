import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';

import {
  mayBeReworded,
  namedTimes,
  pairRowsByValues,
  sameValue,
} from './pair-by-values';
import { rowFolderOwners } from './row-folders';
import { parseNotionDocument } from '../../packages/ui/src/lib/notion-import-html';

const document = new JSDOM('').window.document;
const cell = (type: string, name: string, value: string) =>
  `<tr class="property-row property-row-${type}"><th>${name}</th><td>${value}</td></tr>`;
const choice = (value: string) =>
  `<span class="selected-value">${value}</span>`;
const property = (type: string, value: string) =>
  parseNotionDocument(
    document,
    'Row.html',
    `<table class="properties">${cell(type, 'Value', value)}</table>`
  ).properties!.get('Value')!;

type Page = {
  path: string;
  kind: 'page' | 'database' | 'record';
  name: string;
  row?: boolean;
  titleLink?: string;
  properties?: ReturnType<typeof parseNotionDocument>['properties'];
};
const rowPage = (path: string, title: string, ...cells: string[]): Page => {
  const read = parseNotionDocument(
    document,
    path,
    `<header><h1 class="page-title">${title}</h1><table class="properties">${cells.join('')}</table></header>`
  );
  return {
    path,
    kind: 'page',
    name: read.title,
    row: true,
    titleLink: read.titleLink,
    properties: read.properties,
  };
};
const table = (path: string, ...rows: string[][]) => {
  const database: Page = { path, kind: 'database', name: 'Tasks' };
  return { path, database, rows: rows.map((values) => ({ values })) };
};
const settle = (
  tables: ReturnType<typeof table>[],
  pages: Page[],
  parents?: Parameters<typeof pairRowsByValues>[3],
  rows?: Parameters<typeof pairRowsByValues>[4]
) =>
  pairRowsByValues(
    tables,
    pages,
    rowFolderOwners(tables, new Map()),
    parents,
    rows
  );
const pair = (
  tables: ReturnType<typeof table>[],
  pages: Page[],
  parents?: Parameters<typeof pairRowsByValues>[3]
) => {
  const { paired } = settle(tables, pages, parents);
  return pages.map((page) => {
    const claim = paired.get(page);
    return claim && claim.table.rows.indexOf(claim.row);
  });
};
const CSV = 'Tasks ' + 'a'.repeat(32) + '_all.csv';

test('a page takes the one row its title and values fit', () => {
  const tasks = table(
    CSV,
    ['Name', 'State', 'Due'],
    ['Twin', 'Red', '2026/01/02'],
    ['Twin', 'Blue', '2026/01/03'],
    ['Same', 'Red', ''],
    ['Same', 'Red', ''],
    ['Bare', 'Red', ''],
    ['https://example.com/doc', 'Blue', '']
  );
  assert.deepEqual(
    pair(
      [tasks],
      [
        rowPage(
          'Tasks/Twin.html',
          'Twin',
          cell('select', 'State', choice('Blue'))
        ),
        rowPage(
          'Tasks/Twin 2.html',
          'Twin',
          cell('date', 'Due', '<time>@January 2, 2026</time>')
        ),
        // Two rows read the same, so either serves.
        rowPage(
          'Tasks/Same.html',
          'Same',
          cell('select', 'State', choice('Red'))
        ),
        // The title is all there is to go by.
        rowPage('Tasks/Bare.html', 'Bare'),
        // The CSV writes the address of a title that is a link.
        rowPage(
          'Tasks/Doc.html',
          '<a href="https://example.com/doc">Read me</a>',
          cell('select', 'State', choice('Blue'))
        ),
        // No row holds this value.
        rowPage(
          'Tasks/Bare 2.html',
          'Bare',
          cell('select', 'State', choice('Blue'))
        ),
      ]
    ),
    [2, 1, 3, undefined, 6, undefined]
  );
});

test('a title may differ only where a CSV words it another way', () => {
  for (const [cell, name] of [
    ['Move http://notes.md/ here', 'Move notes.md here'],
    ['Report by  ', 'Report by @Person A'],
    ['Report (by  ) sent', 'Report (by @Person A ) sent'],
    ['https://example.com/doc', 'Read me'],
    ['Untitled (https://example.com/p/1) again', '@Other page again'],
    ['Plan%20B%20aa.html', 'Plan B'],
  ] as const)
    assert.equal(mayBeReworded(cell, name), true, cell);
  for (const [cell, name] of [
    ['Move the notes', 'Move notes.md here'],
    ['Move http://notes.md/ there', 'Move notes.md here'],
    ['Report by  ', 'Report of @Person A'],
    ['', '@Person A'],
    ['Report', 'Report 2'],
  ] as const)
    assert.equal(mayBeReworded(cell, name), false, cell);
});

test('a page of a reworded title takes the one row its values fit', () => {
  const link = (name: string) => `http://${name}/`;
  const tasks = table(
    CSV,
    ['Name', 'State', 'Size'],
    ['Read ' + link('one.md'), 'Red', '1'],
    // The values of these two are the same.
    [link('two.md'), 'Red', '2'],
    [link('three.md'), 'Red', '2'],
    // And these two are the same in full.
    ['Read ' + link('four.md'), 'Red', '4'],
    ['Read ' + link('four.md'), 'Red', '4'],
    // Two pages fit this one.
    ['Read ' + link('five.md'), 'Red', '5'],
    // One value is too little to go by.
    ['Read ' + link('six.md'), 'Red', ''],
    // Its page does not show one of its values.
    ['Read ' + link('seven.md'), 'Red', '7'],
    ['Plain', 'Red', '8']
  );
  const page = (path: string, title: string, size: string) =>
    rowPage(
      `Tasks/${path}.html`,
      title,
      cell('select', 'State', choice('Red')),
      ...(size ? [cell('number', 'Size', size)] : [])
    );
  assert.deepEqual(
    pair(
      [tasks],
      [
        page('One', 'Read one.md', '1'),
        page('Two', 'two.md', '2'),
        page('Four', 'Read four.md', '4'),
        page('Five', 'Read five.md', '5'),
        page('Five 2', 'Read five.md', '5'),
        page('Six', 'Read six.md', ''),
        page('Seven', 'Read seven.md', ''),
        page('Other', 'Another title', '8'),
      ]
    ),
    [1, ...Array(7).fill(undefined)]
  );
});

test('two pages that fit one row leave it undecided', () => {
  const tasks = table(CSV, ['Name', 'State', 'Note'], ['Twin', 'Red', '']);
  const red = cell('select', 'State', choice('Red'));
  assert.deepEqual(
    pair(
      [tasks],
      [
        rowPage('Tasks/Twin.html', 'Twin', red),
        rowPage('Tasks/Twin 2.html', 'Twin', red),
      ]
    ),
    [undefined, undefined]
  );
  // One that shows no value says nothing against the other.
  assert.deepEqual(
    pair(
      [tasks],
      [
        rowPage('Tasks/Twin.html', 'Twin', red),
        rowPage('Tasks/Twin 2.html', 'Twin', cell('text', 'Note', '')),
      ]
    ),
    [1, undefined]
  );
});

test('a page that fits a row of two databases is placed only by its parent', () => {
  const other = 'Tasks ' + 'b'.repeat(32) + '_all.csv';
  const tables = [CSV, other].map((path) =>
    table(path, ['Name', 'State'], ['Twin', 'Red'])
  );
  const id = 'c'.repeat(32);
  const page = rowPage(
    `Tasks/Twin ${id}.html`,
    'Twin',
    cell('select', 'State', choice('Red'))
  );
  assert.deepEqual(pair(tables, [page]), [undefined]);
  assert.deepEqual(
    pair(
      tables,
      [page],
      new Map([[id, { parent: 'b'.repeat(32), kind: 'database' as const }]])
    ),
    [1]
  );
});

test('what is settled decides the rows that are left', () => {
  const tasks = table(
    CSV,
    ['Name', 'State', 'Note'],
    ['Twin', 'Red', ''],
    ['Twin', 'Red', 'https://example.com/a'],
    ['Same', 'Red', ''],
    ['Same', 'Red', '']
  );
  const red = cell('select', 'State', choice('Red'));
  const pages = [
    // How the CSV words this note cannot be compared.
    rowPage('Tasks/Twin.html', 'Twin', red, cell('text', 'Note', 'a page')),
    rowPage('Tasks/Twin 2.html', 'Twin', red, cell('text', 'Note', '')),
    ...[1, 2, 3].map((n) => rowPage(`Tasks/Same ${n}.html`, 'Same', red)),
  ];
  assert.deepEqual(pair([tasks], pages), [
    2,
    1,
    // Three pages for two equal rows: one is no row, and which is unknown.
    undefined,
    undefined,
    undefined,
  ]);
  const { loose } = settle([tasks], pages);
  assert.deepEqual(
    pages.slice(2).map((page) => loose.get(page)?.reason),
    ['several-pages', 'several-pages', 'several-pages']
  );
});

test('a value the page does not list speaks against a row', () => {
  const tasks = table(CSV, ['Name', 'State'], ['', ''], ['', 'Red'], ['A', '']);
  assert.deepEqual(
    pair(
      [tasks],
      [
        rowPage('Tasks/Untitled.html', 'Untitled'),
        rowPage('Tasks/A.html', 'A', cell('person', 'Owner', 'Someone')),
      ]
    ),
    [1, 3]
  );
});

test('a date with a time belongs to the row that has the time', () => {
  const tasks = table(
    CSV,
    ['Name', 'Due'],
    ['Twin', 'January 2, 2026'],
    ['Twin', 'January 2, 2026 3:00 PM']
  );
  const due = (text: string) => cell('date', 'Due', `<time>${text}</time>`);
  assert.deepEqual(
    pair(
      [tasks],
      [
        rowPage('Tasks/Twin.html', 'Twin', due('January 2, 2026 3:00 PM')),
        rowPage('Tasks/Twin 2.html', 'Twin', due('January 2, 2026')),
      ]
    ),
    [2, 1]
  );
});

test('a title that mentions a page is found by the page it names', () => {
  const first = 'Plan%20A%20' + 'c'.repeat(32) + '.html';
  const second = 'Plan%20B%20' + 'd'.repeat(32) + '.html';
  const tasks = table(
    CSV,
    ['Name', 'State'],
    [`Untitled (${first}) `, 'Red'],
    [`Untitled (${second}) done`, 'Red']
  );
  const red = cell('select', 'State', choice('Red'));
  assert.deepEqual(
    pair(
      [tasks],
      [
        rowPage('Tasks/B.html', `<a href="../${second}">@Plan B</a> done`, red),
        rowPage(
          'Tasks/A.html',
          `<a href="../${first}">@Plan with a long name</a>`,
          red
        ),
      ]
    ),
    [2, 1]
  );
});

test('the folder may be named after another table of the same database', () => {
  const database = 'a1b2' + 'c'.repeat(24) + 'd3e4';
  const [empty, filled] = ['Board', 'Shots'].map((name, index) =>
    table(
      `Board ${database}_${name} ${String(index).repeat(32)}_all.csv`,
      ['Name', 'State'],
      ...(index
        ? [
            ['One', 'Red'],
            ['Two', 'Red'],
          ]
        : [])
    )
  );
  const red = cell('select', 'State', choice('Red'));
  const pages = [
    rowPage('Board/One.html', 'One', red),
    rowPage('Board a1b2-d3e4/Two.html', 'Two', red),
  ];
  const { paired } = settle([empty!, filled!], pages);
  assert.deepEqual(
    pages.map((page) => paired.get(page)?.row),
    [filled!.rows[1], filled!.rows[2]]
  );
});

test('Notion tells a template from a row, and a row the CSV left out', () => {
  const [row, extra, template] = ['c', 'd', 'e'].map((c) => c.repeat(32));
  const parent = { parent: 'a'.repeat(32), kind: 'database' as const };
  const tasks = table(CSV, ['Name', 'State'], ['One', 'Red']);
  const red = cell('select', 'State', choice('Red'));
  const pages = [
    rowPage(`Tasks/One ${template}.html`, 'One', red),
    rowPage(`Tasks/One ${row}.html`, 'One', red),
    rowPage(`Tasks/Untitled ${extra}.html`, 'Untitled', red),
  ];
  const { paired, loose, added } = settle(
    [tasks],
    pages,
    new Map([row, extra, template].map((id) => [id!, parent])),
    {
      format: 1,
      fetchedAt: '2026-01-01T00:00:00.000Z',
      missing: [],
      databases: {
        ['a'.repeat(32)]: {
          fields: {},
          rows: [row, extra].map((id) => ({ id: id!, title: '', values: {} })),
        },
      },
    }
  );
  assert.equal(loose.get(pages[0]!)?.reason, 'template');
  assert.equal(paired.get(pages[1]!)?.row, tasks.rows[1]);
  assert.deepEqual(added.get(pages[2]!)?.row.values, ['', 'Red']);
  // A row deleted after the export is not listed, but its row is there.
  const later = table(CSV, ['Name', 'State'], ['One', 'Red'], ['Two', 'Red']);
  const deleted = rowPage(`Tasks/Two ${template}.html`, 'Two', red);
  const kept = settle(
    [later],
    [deleted, pages[1]!],
    new Map([row, template].map((id) => [id!, parent])),
    {
      format: 1,
      fetchedAt: '2026-01-01T00:00:00.000Z',
      missing: [],
      databases: {
        ['a'.repeat(32)]: {
          fields: {},
          rows: [{ id: row!, title: '', values: {} }],
        },
      },
    }
  );
  assert.equal(kept.paired.get(deleted)?.row, later.rows[2]);
  assert.equal(kept.loose.size, 0);
  // Without Notion, a page left over once every row has one is no row.
  const alone = settle(
    [tasks],
    [pages[1]!, rowPage('Tasks/Form.html', 'Form')]
  );
  assert.deepEqual(
    [...alone.loose.values()].map(({ reason }) => reason),
    ['likely-template']
  );
});

test('a value is compared the way each side writes it', () => {
  assert.equal(sameValue(property('text', 'one<br>two'), 'one\ntwo'), true);
  assert.equal(
    sameValue(property('text', 'the page'), 'the page (https://example.com/)'),
    true
  );
  assert.equal(sameValue(property('text', 'one'), 'two'), false);
  assert.equal(sameValue(property('auto_increment_id', 'JOB-7'), '7'), true);
  assert.equal(sameValue(property('auto_increment_id', 'JOB-7'), '8'), false);
  assert.equal(sameValue(property('person', 'Someone'), 'Other'), undefined);
  const day = property('date', '<time>@January 2, 2026 3:00 PM</time>');
  assert.equal(sameValue(day, '2026/01/02 15:00'), true);
  assert.equal(sameValue(day, '2026/01/02 16:00'), false);
  assert.equal(sameValue(day, 'sometime'), undefined);
  assert.deepEqual(namedTimes('2026/01/02 → 2026/01/04'), [
    { date: '2026-1-2' },
    { date: '2026-1-4' },
  ]);
  assert.deepEqual(namedTimes('2026/01/02 9:00 (GMT+9) → 10:30'), [
    { date: '2026-1-2', time: '9:00' },
    { date: '2026-1-2', time: '10:30' },
  ]);
});
