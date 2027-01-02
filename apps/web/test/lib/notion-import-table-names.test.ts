import { strToU8, zipSync } from 'fflate';
import { expect, it } from 'vitest';

import { previewNotionZip } from '@colanode/ui/lib/notion-import';

const id = (digit: string) => digit.repeat(32);
const page = (title: string, body: string) =>
  `<header><h1 class="page-title">${title}</h1></header><div class="page-body">${body}</div>`;

/** Each item with what it is in and its text. */
const preview = (files: Record<string, string>) => {
  const { items } = previewNotionZip(
    zipSync(
      Object.fromEntries(
        Object.entries(files).map(([path, value]) => [path, strToU8(value)])
      )
    )
  );
  const named = new Map(items.map((item) => [item.path, item]));
  return items
    .map(({ kind, name, parent, body }) => {
      const text = JSON.stringify(body).match(/Text \w/)?.[0] ?? '';
      const above = parent ? (named.get(parent)?.name ?? '?') : '';
      return `${above}/${kind}:${name}|${text}`;
    })
    .sort();
};
const expected = [
  '/page:Folder|',
  'Board/record:Row A|Text A',
  'Board/record:Row B|Text B',
  'Folder/database:Board|',
];

it.each([
  ['the name of the page', 'Board', 'Board'],
  ['another name', 'Table name', 'Board'],
  ['another name, also on the folder of the rows', 'Table name', 'Table name'],
])('joins the page of a database and a table with %s', (_, table, rows) => {
  expect(
    preview({
      [`Folder ${id('f')}.html`]: page('Folder', ''),
      [`Folder ${id('f')}/Board ${id('1')}.html`]: page('Board', ''),
      [`Folder ${id('f')}/${table} ${id('1')}_all.csv`]:
        'Name,Status\nRow A,Open\nRow B,Done\n',
      [`Folder ${id('f')}/${rows}/Row A ${id('2')}.html`]: page(
        'Row A',
        '<p>Text A</p>'
      ),
      [`Folder ${id('f')}/${rows}/Row B ${id('3')}.html`]: page(
        'Row B',
        '<p>Text B</p>'
      ),
    })
  ).toEqual(expected);
});

it('finds the page of a row by the ID in a path that is not there', () => {
  const row = (digit: string, status: string) =>
    `<tr><td class="cell-title"><a href="Elsewhere/Row ${id(digit)}.html">Row</a></td><td>${status}</td></tr>`;
  expect(
    preview({
      [`Board ${id('1')}.html`]: page(
        'Board',
        `<table class="collection-content"><thead><tr><th>Name</th><th>Status</th></tr></thead><tbody>${row('2', 'Open')}${row('3', 'Done')}</tbody></table>`
      ),
      [`Table name ${id('1')}_all.csv`]: 'Name,Status\nRow,Open\nRow,Done\n',
      [`Board/Row ${id('2')}.html`]: page('Row', '<p>Text A</p>'),
      [`Board/Row ${id('3')}.html`]: page('Row', '<p>Text B</p>'),
    })
  ).toEqual([
    '/database:Board|',
    'Board/record:Row|Text A',
    'Board/record:Row|Text B',
  ]);
});

it('joins rows to the table beside their folder by their titles', () => {
  const files = {
    [`Folder ${id('f')}.html`]: page('Folder', ''),
    [`Folder ${id('f')}/Table name ${id('1')}_all.csv`]:
      'Name,Status\nRow A,Open\nRow B,Done\n',
    [`Folder ${id('f')}/Board/Row A ${id('2')}.html`]: page(
      'Row A',
      '<p>Text A</p>'
    ),
    [`Folder ${id('f')}/Board/Row B ${id('3')}.html`]: page(
      'Row B',
      '<p>Text B</p>'
    ),
  };
  expect(preview(files)).toEqual([
    '/page:Folder|',
    'Folder/database:Table name|',
    'Table name/record:Row A|Text A',
    'Table name/record:Row B|Text B',
  ]);
  // Two tables could be meant, so neither is taken.
  expect(
    preview({
      ...files,
      [`Folder ${id('f')}/Second ${id('4')}_all.csv`]:
        'Name,Status\nRow A,Open\nRow B,Done\n',
    })
  ).toEqual(
    expect.arrayContaining(['Table name/record:Row A|', 'Second/record:Row A|'])
  );
});

it('does not show the ID of a table without a page', () => {
  expect(
    preview({ [`Table name ${id('1')}_all.csv`]: 'Name\nRow A\n' })
  ).toContain('/database:Table name|');
  expect(preview({ 'Table_all.csv': 'Name\nRow A\n' })).toContain(
    '/database:Table_all|'
  );
});
