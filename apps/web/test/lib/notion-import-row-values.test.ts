import { getSchema } from '@tiptap/core';
import { strToU8, zipSync } from 'fflate';
import { expect, it } from 'vitest';

import { buildEditorContent, mapContentsToBlocks } from '@colanode/client/lib';
import { richTextContentSchema } from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import {
  DocumentNode,
  TextNode,
  ParagraphNode,
  BlockquoteNode,
  TaskListNode,
  TaskItemNode,
  CodeBlockNode,
  TableNode,
  TableRowNode,
  TableHeaderNode,
  TableCellNode,
  FileNode,
  ColorMark,
  HighlightMark,
  IdExtension,
} from '@colanode/ui/editor/extensions';
import {
  notionZipPreviewReport,
  previewNotionZip,
} from '@colanode/ui/lib/notion-import';
import { buildNotionRecordFields } from '@colanode/ui/lib/notion-import-fields';

const archive = (files: Record<string, string>) =>
  zipSync(
    Object.fromEntries(
      Object.entries(files).map(([path, text]) => [path, strToU8(text)])
    )
  );
const row = (state: string, body: string) =>
  '<table class="properties"><tr class="property-row property-row-select"><th>State</th><td><span class="selected-value">' +
  state +
  '</span></td></tr><tr class="property-row property-row-text"><th>Empty</th><td></td></tr></table>' +
  '<div class="page-body"><p>' +
  body +
  '</p></div>';

it('integrates properties, TOC, aside colors and task/code structure without duplicating values', () => {
  const path = 'Lost ' + 'a'.repeat(32) + '.html';
  const source = row('Waiting', 'Body sentinel')
    .replace(
      '</table>',
      '<tr class="property-row property-row-file"><th>Files</th><td><span><a href="files/property.txt">property.txt</a></span></td></tr></table>'
    )
    .replace(
      '<p>Body sentinel</p>',
      '<aside class="callout block-color-blue_background" data-notion-callout><div><span class="icon" data-emoji="💡"></span></div><div><ul class="block-color-teal_background"><li><input type="checkbox" checked/><span><mark class="highlight-red">Task sentinel</mark></span><div><pre class="block-color-yellow_background"><code class="language-python">print(1)</code></pre></div></li></ul><p>Body sentinel</p></div></aside>'
    );
  const plan = previewNotionZip(
    archive({
      [path]: '<nav class="table_of_contents">Contents</nav>' + source,
      'files/property.txt': 'Property attachment sentinel',
    })
  );
  const item = plan.items.find((item) => item.path === path)!;
  expect(item.kind).toBe('page');
  expect(item.body.filter((node) => node.type === 'table')).toHaveLength(1);
  expect(JSON.stringify(item.body).match(/Waiting/g)).toHaveLength(1);
  expect(plan.attachments.map((file) => file.path)).toEqual([
    'files/property.txt',
  ]);
  expect(
    plan.warnings.some((message) => message.includes('table of contents'))
  ).toBe(true);
  expect(
    plan.warnings.some((message) => message.includes('property values'))
  ).toBe(true);
  const schema = getSchema([
    DocumentNode,
    TextNode,
    ParagraphNode,
    BlockquoteNode,
    TaskListNode,
    TaskItemNode,
    CodeBlockNode,
    TableNode,
    TableRowNode,
    TableHeaderNode,
    TableCellNode,
    FileNode,
    ColorMark,
    HighlightMark,
    IdExtension,
  ]);
  const doc = new YDoc();
  doc.update(richTextContentSchema, {
    type: 'rich_text',
    blocks: mapContentsToBlocks('page', item.body, new Map()),
  });
  const loaded = buildEditorContent(
    'page',
    new YDoc(encodeState(doc.getState())).getObject()
  );
  const node = schema.nodeFromJSON(loaded);
  expect(() => node.check()).not.toThrow();
  const nodes: (typeof loaded)[] = [];
  node.descendants((child) => {
    nodes.push(child.toJSON());
  });
  expect(nodes.find((node) => node.type === 'taskItem')?.attrs).toMatchObject({
    checked: true,
    blockBackground: 'green',
  });
  expect(nodes.find((node) => node.type === 'codeBlock')?.attrs).toMatchObject({
    language: 'python',
    blockBackground: 'yellow',
  });
  expect(JSON.stringify(loaded)).toContain('Body sentinel');
  expect(nodes.filter((node) => node.type === 'file')).toHaveLength(1);
});

it('keeps the values of a row page that no database claims', () => {
  const lost = 'Lost/Solaris ' + 'c'.repeat(32) + '.html';
  const plan = previewNotionZip(
    archive({
      'Books.csv': 'Name,State\nDune,Read',
      'Books/Dune.html': row('Read', 'Spice'),
      [lost]: row('Waiting', 'Ocean'),
    })
  );
  const find = (path: string) => plan.items.find((item) => item.path === path)!;
  expect(find('Books/Dune.html').kind).toBe('record');
  expect(JSON.stringify(find('Books/Dune.html').body)).not.toContain('Read');
  expect(find(lost).kind).toBe('page');
  const text = (value: string) => ({
    type: 'paragraph',
    content: [{ type: 'text', text: value }],
  });
  expect(find(lost).body).toEqual([
    {
      type: 'table',
      content: [
        {
          type: 'tableRow',
          content: [
            { type: 'tableHeader', content: [text('State')] },
            { type: 'tableCell', content: [text('Waiting')] },
          ],
        },
      ],
    },
    text('Ocean'),
  ]);
  expect(plan.warnings.join()).toContain(
    'Kept the property values of 1 database row '
  );
});

it('does not assign an independent page to a foreign row with the same title', () => {
  const database = 'Books ' + 'b'.repeat(32);
  const known = database + '/Twin ' + 'c'.repeat(32) + '.html';
  const lost = 'Lost/Twin ' + 'd'.repeat(32) + '.html';
  const files = {
    [database + '.csv']: 'Name,State\nTwin,Read',
    [known]: row('Read', 'Known body sentinel'),
    [lost]: row('Waiting', 'Independent body sentinel'),
  };
  for (const entries of [
    Object.entries(files),
    Object.entries(files).reverse(),
  ]) {
    const plan = previewNotionZip(archive(Object.fromEntries(entries)));
    const knownItem = plan.items.find((item) => item.path === known)!;
    const lostItem = plan.items.find((item) => item.path === lost)!;
    expect(knownItem.kind).toBe('record');
    expect(knownItem.parent).toBe(database + '.csv');
    expect(lostItem.kind).toBe('page');
    expect(lostItem.body.filter((node) => node.type === 'table')).toHaveLength(
      1
    );
    expect(JSON.stringify(lostItem.body)).toContain('Waiting');
    expect(JSON.stringify(lostItem.body)).toContain(
      'Independent body sentinel'
    );
    expect(JSON.stringify(knownItem.body)).not.toContain(
      'Independent body sentinel'
    );
  }
});

it('keeps a relation of an unclaimed row only where the import holds the other row', () => {
  const lost = 'Lost/Solaris ' + 'c'.repeat(32) + '.html';
  const author = 'Author ' + 'd'.repeat(32) + '.html';
  const moved = 'Moved ' + 'e'.repeat(32) + '.html';
  const gone = 'f'.repeat(32);
  const icon = '<span class="icon">📄</span>';
  const relation = (name: string, value: string) =>
    `<tr class="property-row property-row-relation"><th>${name}</th><td>${value}</td></tr>`;
  const relatives =
    `<a href="../${encodeURI(author)}">${icon}Author</a>` +
    `<a href="../Private/Secret%20${gone}.html">${icon}Secret</a>` +
    `<a href="../Private/${encodeURI(moved)}">Moved</a>`;
  const plan = previewNotionZip(
    archive({
      [lost]:
        '<article class="page"><header><h1 class="page-title">Solaris</h1><table class="properties"><tbody>' +
        relation('Written by', relatives) +
        relation('Client', `<a href="Hidden%20${gone}.html">Hidden</a>`) +
        relation('Plain', 'Unlinked') +
        relation('Web', `<a href="https://www.notion.so/${gone}">Remote</a>`) +
        '</tbody></table></header><div class="page-body"><p>Ocean</p></div></article>',
      [author]: '<p>Author body</p>',
      [moved]: '<p>Moved body</p>',
    })
  );
  const item = plan.items.find(({ path }) => path === lost)!;
  expect(item.kind).toBe('page');
  const body = JSON.stringify(item.body);
  for (const hidden of [
    'Secret',
    'Private',
    gone,
    'Hidden',
    'Unlinked',
    'Remote',
  ])
    expect(body).not.toContain(hidden);
  for (const property of ['Client', 'Plain', 'Web'])
    expect(body).not.toContain(property);
  expect(body).toContain('Written by');
  expect(body).toContain('import:' + author);
  expect(body).toContain('import:' + moved);
  expect(body).toContain('Ocean');

  expect(
    plan.relationsWithheld.map(({ path, name, target }) => [path, name, target])
  ).toEqual([
    [lost, 'Written by', 'Secret'],
    [lost, 'Client', 'Hidden'],
    [lost, 'Plain', 'Unlinked'],
    [lost, 'Web', 'Remote'],
  ]);
  const report = notionZipPreviewReport(plan, {
    workspaceId: 'workspace',
    parentId: 'parent',
  });
  expect(report.relationsWithheldCount).toBe(4);
  expect(report.differenceCounts['relation-withheld']).toBe(4);
  // The names are in the one list, not in what the pages or notices repeat.
  expect(JSON.stringify([report.differences, plan.warnings])).not.toMatch(
    /Secret|Hidden|Unlinked|Remote/
  );
});

it('keeps the names of rows outside the import out of rollups', () => {
  const database = 'Books ' + 'b'.repeat(32);
  const gone = 'f'.repeat(32);
  const cells = (rows: [type: string, name: string, value: string][]) =>
    '<article class="page"><header><h1 class="page-title">Row</h1><table class="properties"><tbody>' +
    rows
      .map(
        ([type, name, value]) =>
          `<tr class="property-row property-row-${type}"><th>${name}</th><td>${value}</td></tr>`
      )
      .join('') +
    '</tbody></table></header><div class="page-body"><p>Text</p></div></article>';
  const related = (up: string): [string, string, string] => [
    'relation',
    'Series',
    `<a href="${up}Solaris%20${'d'.repeat(32)}.html">Solaris</a><a href="${up}Private/Secret,%20Vol%201%20${gone}.html">Secret, Vol 1</a>`,
  ];
  const rollups: [string, string, string][] = [
    ['rollup', 'Titles', 'Solaris, Secret, Vol 1'],
    ['rollup', 'Count', '2'],
    ['rollup', 'Total', '¥1,200'],
    ['rollup', 'Latest', 'January 5, 2026 → February 3, 2026'],
    ['rollup', 'States', 'Reading,Done'],
  ];
  const dune = database + '/Dune ' + 'c'.repeat(32) + '.html';
  const lost = 'Lost/Stray ' + 'e'.repeat(32) + '.html';
  const alone = 'Lost/Alone ' + 'a'.repeat(32) + '.html';
  const plan = previewNotionZip(
    archive({
      [database + '.csv']:
        'Name,Titles,Count,Total,Latest,States\n' +
        'Dune,"Solaris, Secret, Vol 1",2,"¥1,200","January 5, 2026 → February 3, 2026","Reading,Done"',
      [dune]: cells([related('../'), ...rollups]),
      [lost]: cells([related('../'), ...rollups]),
      [alone]: cells([
        ['rollup', 'Titles', 'Unknown'],
        ['rollup', 'Count', '3'],
      ]),
      ['Solaris ' + 'd'.repeat(32) + '.html']: cells([]),
    })
  );
  const item = (path: string) => plan.items.find((item) => item.path === path)!;
  expect(item(dune).kind).toBe('record');
  const columns = plan.fields.get(database + '.csv')!;
  const values = buildNotionRecordFields(columns, item(dune));
  expect(
    Object.fromEntries(
      columns.map(({ field }) => [field.name, values[field.id]?.value])
    )
  ).toMatchObject({
    Titles: 'Solaris',
    Count: '2',
    Total: '¥1,200',
    Latest: 'January 5, 2026 → February 3, 2026',
    States: 'Reading,Done',
  });
  expect(item(lost).kind).toBe('page');
  const page = JSON.stringify(item(lost).body);
  expect(page).not.toContain('Secret');
  for (const kept of ['Solaris', '¥1,200', 'February 3, 2026', 'Reading,Done'])
    expect(page).toContain(kept);
  // No relation of the row says whose words these are.
  const unchecked = JSON.stringify(item(alone).body);
  expect(unchecked).not.toContain('Unknown');
  expect(unchecked).toContain('"3"');
  expect(
    plan.relationsWithheld
      .filter(({ name }) => name === 'Titles')
      .map(({ path, target, reason }) => [path, target, reason])
      .sort()
  ).toEqual(
    [
      [dune, 'Secret, Vol 1', 'not-found'],
      [lost, 'Secret, Vol 1', 'not-found'],
      [alone, 'Unknown', 'not-checked'],
    ].sort()
  );
});
