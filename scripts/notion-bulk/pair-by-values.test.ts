import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';

import { namedTimes, pairRowsByValues, sameValue } from './pair-by-values';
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
const pair = (
  tables: ReturnType<typeof table>[],
  pages: Page[],
  parents?: Parameters<typeof pairRowsByValues>[3]
) => {
  const paired = pairRowsByValues(
    tables,
    pages,
    rowFolderOwners(tables, new Map()),
    parents
  );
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
        // Two rows read the same.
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
    [2, 1, undefined, undefined, 6, undefined]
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
});
