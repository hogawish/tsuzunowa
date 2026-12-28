import { strToU8, zipSync } from 'fflate';
import { expect, it } from 'vitest';

import { previewNotionZip } from '@colanode/ui/lib/notion-import';
import { parseNotionDocument } from '@colanode/ui/lib/notion-import-html';
import { readCollections } from '@colanode/ui/lib/notion-import-rows';

const archive = (files: Record<string, string>) =>
  zipSync(
    Object.fromEntries(
      Object.entries(files).map(([path, text]) => [path, strToU8(text)])
    )
  );
// Notion draws the first letter of a name for a person without a picture.
const person = (name: string) =>
  '<span class="user"><span class="icon text-icon user-icon"><span class="user-icon-inner">' +
  [...name][0] +
  '</span></span>' +
  name +
  '</span>';
const pictured = (name: string) =>
  '<span class="user"><img src="https://example.com/a.png" class="icon user-icon"/>' +
  name +
  '</span>';
const mention = (name: string) => '<span class="user">@' + name + '</span>';
const table = (id: string, rows: string[][], rowIds: string[] = []) =>
  '<div id="' +
  id +
  '"><table class="collection-content"><thead><tr>' +
  rows[0]!.map((cell) => '<th>' + cell + '</th>').join('') +
  '</tr></thead><tbody>' +
  rows
    .slice(1)
    .map(
      (cells, index) =>
        '<tr id="' +
        (rowIds[index] ?? '') +
        '">' +
        cells.map((cell) => '<td>' + cell + '</td>').join('') +
        '</tr>'
    )
    .join('') +
  '</tbody></table></div>';
const parse = (html: string) =>
  parseNotionDocument(document, 'Page.html', html);
const text = (node: unknown): string =>
  typeof node === 'object' && node
    ? 'text' in node && typeof node.text === 'string'
      ? node.text
      : 'content' in node && Array.isArray(node.content)
        ? node.content.map(text).join('')
        : ''
    : '';

// Each cell, and what a CSV of the same export says.
const cells: [string, string][] = [
  [person('森野あおい'), '森野あおい'],
  // A name may start with the same letter twice.
  [person('佐佐木はる'), '佐佐木はる'],
  [person('A'), 'A'],
  [pictured('Ann Example'), 'Ann Example'],
  [
    person('森野あおい') + pictured('Ann Example') + person('佐佐木はる'),
    '森野あおい, Ann Example, 佐佐木はる',
  ],
];

it('reads people of an exported table as the CSV names them', () => {
  const { fragment } = parse(
    '<div class="page-body">' +
      table('1'.repeat(32), [
        ['Name', 'Owner'],
        ...cells.map(([html], index) => ['Row ' + index, html]),
      ]) +
      '</div>'
  );
  const rows = readCollections(fragment, 'Page.html')[0]!.rows.slice(1);
  expect(rows.map((row) => row.values[1])).toEqual(cells.map(([, csv]) => csv));
  expect(rows.map((row) => row.evidence![1]!.text)).toEqual(
    cells.map(([, csv]) => csv)
  );
});

it('reads people in the values of a row as the CSV names them', () => {
  const { properties } = parse(
    '<table class="properties"><tbody>' +
      cells
        .map(
          ([html], index) =>
            '<tr class="property-row property-row-' +
            (index ? 'person' : 'created_by') +
            '"><th>P' +
            index +
            '</th><td>' +
            html +
            '</td></tr>'
        )
        .join('') +
      '</tbody></table><div class="page-body"></div>'
  );
  expect([...properties.values()].map((value) => value?.text)).toEqual(
    cells.map(([, csv]) => csv)
  );
});

it('joins a row to its page where a person has no picture', () => {
  const database = 'a'.repeat(32);
  const id = 'b'.repeat(32);
  const page = 'Shots/Opening ' + id + '.html';
  const plan = previewNotionZip(
    archive({
      ['Shots ' + database + '.csv']:
        'Name,Owner\nOpening,"森野あおい, 佐佐木はる"',
      ['Shots ' + database + '.html']: table(
        database,
        [
          ['Name', 'Owner'],
          [
            '<a href="' + encodeURI(page) + '">Opening</a>',
            person('森野あおい') + person('佐佐木はる'),
          ],
        ],
        [id]
      ),
      [page]: '<div class="page-body"><p>Body of the row</p></div>',
    })
  );
  const item = plan.items.find(({ path }) => path === page)!;
  expect(item.kind).toBe('record');
  expect(item.values).toEqual(['Opening', '森野あおい, 佐佐木はる']);
});

it('keeps the letter out of page text, and mentions as they are written', () => {
  const plan = previewNotionZip(
    archive({
      'Page.html':
        '<div class="page-body"><p>Ask ' +
        mention('森野あおい') +
        ' or ' +
        mention('佐佐木はる') +
        '</p><div><span class="user"><span class="icon text-icon user-icon"><span class="user-icon-inner">佐</span></span><span><b>佐佐木はる</b> <time>May 1, 2030</time></span></span><p>A comment</p></div>' +
        table('1'.repeat(32), [
          ['Name', 'Owner'],
          ['Row', person('森野あおい') + person('佐佐木はる')],
        ]) +
        '</div>',
    })
  );
  const body = plan.items
    .find(({ path }) => path === 'Page.html')!
    .body.map(text)
    .join('\n');
  expect(body).toContain('Ask @森野あおい or @佐佐木はる');
  expect(body).toContain('佐佐木はる May 1, 2030');
  expect(JSON.stringify(plan.items)).not.toMatch(/佐佐佐|森森/);
  // The table has no CSV, so its rows are read from the page.
  expect(plan.items.find(({ kind }) => kind === 'record')!.values).toEqual([
    'Row',
    '森野あおい, 佐佐木はる',
  ]);
});

it('puts no comma between mentions that text already separates', () => {
  const plan = previewNotionZip(
    archive({
      ['Lost ' + 'c'.repeat(32) + '.html']:
        '<table class="properties"><tbody><tr class="property-row property-row-text"><th>Note</th><td>' +
        mention('森野あおい') +
        ' and ' +
        mention('佐佐木はる') +
        '</td></tr><tr class="property-row property-row-person"><th>Owner</th><td>' +
        person('森野あおい') +
        person('佐佐木はる') +
        '</td></tr></tbody></table><div class="page-body"><p>Text</p></div>',
    })
  );
  const body = plan.items[0]!.body.map(text).join('\n');
  expect(body).toContain('@森野あおい and @佐佐木はる');
  expect(body).toContain('森野あおい, 佐佐木はる');
  expect(body).not.toContain(', ,');
});
