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

it('keeps tables of one ID in two folders apart', () => {
  const at = (name: string, file: string) => `${name} ${id(file)}`;
  const { items, fields } = previewNotionZip(
    zipSync(
      Object.fromEntries(
        Object.entries({
          [`${at('Folder', 'f')}.html`]: page('Folder', ''),
          [`${at('Other', '8')}.html`]: page('Other', ''),
          [`${at('Folder', 'f')}/Board ${id('1')}_all.csv`]:
            'Name,Status,Owner,Note\nRow A,Open,Ann,n1\nRow B,Done,Bob,n2\n',
          [`${at('Other', '8')}/Board ${id('1')}_all.csv`]:
            'Name,Note\nRow A,n1\nRow B,n2\n',
          [`${at('Folder', 'f')}/Board ${id('1')}.html`]: page('Board', ''),
          [`${at('Folder', 'f')}/Board/Row A ${id('2')}.html`]: page(
            'Row A',
            '<p>Text A</p>'
          ),
          [`${at('Folder', 'f')}/Board/Row B ${id('3')}.html`]: page(
            'Row B',
            '<p>Text B</p>'
          ),
        }).map(([path, value]) => [path, strToU8(value)])
      )
    )
  );
  const databases = items.filter(({ kind }) => kind === 'database');
  expect(
    databases.map((database) => ({
      columns: database.columns,
      fields: fields.get(database.path)?.length,
      rows: items
        .filter(({ parent }) => parent === database.path)
        .map(({ values, body }) => [
          ...values!,
          JSON.stringify(body).match(/Text \w/)?.[0],
        ]),
    }))
  ).toEqual(
    expect.arrayContaining([
      {
        columns: ['Name', 'Status', 'Owner', 'Note'],
        fields: 3,
        rows: [
          ['Row A', 'Open', 'Ann', 'n1', 'Text A'],
          ['Row B', 'Done', 'Bob', 'n2', 'Text B'],
        ],
      },
      {
        columns: ['Name', 'Note'],
        fields: 1,
        rows: [
          ['Row A', 'n1', undefined],
          ['Row B', 'n2', undefined],
        ],
      },
    ])
  );
  expect(databases).toHaveLength(2);
});

it.each(['Table name', 'Board'])(
  'keeps the text on the page of a database, with a table named %s',
  (name) => {
    const files = (text: string) => ({
      [`Folder ${id('f')}.html`]: page('Folder', ''),
      [`Folder ${id('f')}/Board ${id('1')}.html`]: page(
        'Board',
        `${text}<div class="page-body"><a href="${encodeURIComponent(`${name} ${id('1')}_all.csv`)}"><code>${name}</code></a><br/></div>`
      ),
      [`Folder ${id('f')}/${name} ${id('1')}_all.csv`]:
        'Name,Status\nRow A,Open\nRow B,Done\n',
    });
    const rows = ['Board/record:Row A|', 'Board/record:Row B|'];
    expect(preview(files('<p>Text C</p>'))).toEqual(
      [
        '/page:Folder|',
        ...rows,
        'Folder/database:Board|',
        'Folder/page:Board|Text C',
      ].sort()
    );
    expect(preview(files(''))).toEqual(
      ['/page:Folder|', ...rows, 'Folder/database:Board|'].sort()
    );
  }
);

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
