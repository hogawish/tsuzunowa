import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import Zip from 'adm-zip';

import { YDoc } from '@colanode/crdt';

import { fingerprintZip, withArchive, type ArchiveFile } from './archive';
import { withArchiveSet } from './archive-set';
import {
  attributes,
  bodyMutations,
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';
import { buildPlan, type NotionParent } from './plan';
import { buildSourceUnion } from './source-union';

const id = (digit: string) => digit.repeat(32);
const limits = { maxEntries: 1000, maxExpandedBytes: 1024 ** 2 };
type Files = Record<string, string>;

const page = (title: string, body: string, status?: string) =>
  `<header><h1 class="page-title">${title}</h1>` +
  (status
    ? `<table class="properties"><tbody><tr class="property-row property-row-text"><th>Status</th><td>${status}</td></tr></tbody></table>`
    : '') +
  `</header><div class="page-body">${body}</div>`;
const csv = (...rows: string[]) => 'Name,Status\n' + rows.join('\n') + '\n';

/** What a person would see of a plan: places, names, values and text. */
async function planned(
  t: TestContext,
  exports: Files[],
  parents?: ReadonlyMap<string, NotionParent>
) {
  const root = await mkdtemp(join(tmpdir(), 'single-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources: Awaited<ReturnType<typeof fingerprintZip>>[] = [];
  for (const [index, files] of exports.entries()) {
    const zip = new Zip();
    for (const [path, content] of Object.entries(files))
      zip.addFile(path, Buffer.from(content));
    const path = join(root, index + '.zip');
    await writeFile(path, zip.toBuffer());
    sources.push(await fingerprintZip(path));
  }
  const output = join(root, 'output');
  await mkdir(output);
  return withCheckpoint(output, async (db) => {
    const build = async (
      archive: ReadonlyMap<string, ArchiveFile>,
      joined: boolean
    ) => {
      await buildPlan(
        db,
        archive,
        'Trial',
        undefined,
        parents,
        false,
        undefined,
        joined ? undefined : await buildSourceUnion(archive, parents)
      );
      const nodes = new Map(
        (db.prepare('SELECT * FROM nodes').all() as PlannedNode[]).map(
          (node) => [node.id, { ...node, attrs: attributes(node) }]
        )
      );
      const place = (node: string): string => {
        const found = nodes.get(node);
        if (!found) return '';
        const name = 'name' in found.attrs ? found.attrs.name : '';
        return `${place(found.parent_id)}/${found.attrs.type}:${name}`;
      };
      return [...nodes.values()]
        .filter(({ attrs }) =>
          ['page', 'database', 'record'].includes(attrs.type)
        )
        .map(({ id, attrs, parent_id }) => {
          const parent = nodes.get(parent_id)?.attrs;
          const fields = parent?.type === 'database' ? parent.fields : {};
          const body = new YDoc(
            [...bodyMutations(db, id)].map(({ data }) => data.data)
          ).getObject() as {
            blocks?: Record<string, { content?: { text?: string }[] }>;
          };
          return JSON.stringify({
            place: place(id),
            notion: attrs.metadata?.['notion.id'],
            values:
              attrs.type === 'record'
                ? Object.entries(attrs.fields).map(([field, { value }]) => [
                    fields[field]?.name,
                    value,
                  ])
                : undefined,
            text: Object.values(body.blocks ?? {})
              .flatMap(({ content }) => content?.map(({ text }) => text) ?? [])
              .join(' '),
          });
        })
        .filter((line) => !line.includes('Unrelated'))
        .sort();
    };
    return sources.length === 1
      ? withArchive(sources[0]!.path, output, limits, (archive) =>
          build(archive, true)
        )
      : withArchiveSet(sources, output, limits, (archive, layout) =>
          build(archive, layout.whole)
        );
  });
}

const folder = { [`Folder ${id('f')}.html`]: page('Folder', '<p>Top</p>') };
const rows = (path: string, first = '2', second = '3') => ({
  [`${path}/Row A ${id(first)}.html`]: page('Row A', '<p>Text A</p>', 'Open'),
  [`${path}/Row B ${id(second)}.html`]: page('Row B', '<p>Text B</p>', 'Done'),
});
const table = csv('Row A,Open', 'Row B,Done');
const other = { [`Unrelated ${id('e')}.html`]: page('Unrelated', '') };

const cases: Record<
  string,
  {
    files: Files;
    expected: string[];
    parents?: ReadonlyMap<string, NotionParent>;
  }
> = {
  'a row links to its page by a path that is not in the export': {
    files: {
      ...folder,
      [`Folder/Board ${id('1')}.html`]: page(
        'Board',
        '<table class="collection-content"><thead><tr><th>Name</th><th>Status</th></tr></thead><tbody>' +
          ['2', '3']
            .map(
              (row, n) =>
                `<tr><td class="cell-title"><a href="Elsewhere/Row ${id(row)}.html">Row</a></td><td>${['Open', 'Done'][n]}</td></tr>`
            )
            .join('') +
          '</tbody></table>'
      ),
      [`Folder/Table name ${id('1')}_all.csv`]: csv('Row,Open', 'Row,Done'),
      [`Folder/Board/Row ${id('2')}.html`]: page('Row', '<p>Text A</p>'),
      [`Folder/Board/Row ${id('3')}.html`]: page('Row', '<p>Text B</p>'),
    },
    expected: [
      'page:Folder|Top',
      'page:Folder/database:Board|',
      'page:Folder/database:Board/record:Row|Text A',
      'page:Folder/database:Board/record:Row|Text B',
    ],
  },
  'Notion has a linked page elsewhere': {
    files: {
      [`Linking ${id('1')}.html`]: page(
        'Linking',
        `<figure class="link-to-page" id="${id('2')}"><a href="Linked ${id('2')}.html">Linked</a></figure>`
      ),
      [`Linked ${id('2')}.html`]: page('Linked', '<p>Text</p>'),
      [`Owner ${id('3')}.html`]: page('Owner', ''),
    },
    parents: new Map<string, NotionParent>([
      [id('1'), { kind: 'page', parent: null }],
      [id('2'), { kind: 'page', parent: id('3') }],
      [id('3'), { kind: 'page', parent: null }],
    ]),
    expected: [
      'page:Linking|Linked',
      'page:Owner|',
      'page:Owner/page:Linked|Text',
    ],
  },
  'Notion does not say enough about a linked page': {
    files: {
      [`Linking ${id('1')}.html`]: page(
        'Linking',
        `<figure class="link-to-page" id="${id('2')}"><a href="Linked ${id('2')}.html">Linked</a></figure>`
      ),
      [`Linked ${id('2')}.html`]: page('Linked', '<p>Text</p>'),
    },
    parents: new Map<string, NotionParent>([
      [id('1'), { kind: 'page', parent: null }],
      [id('2'), { kind: 'page', parent: id('7') }],
    ]),
    expected: ['page:Linking|', 'page:Linking/page:Linked|Text'],
  },
  'the page is not there and the folder has another name': {
    files: {
      ...folder,
      [`Folder/Table name ${id('1')}_all.csv`]: table,
      ...rows('Folder/Board'),
    },
    expected: [
      'page:Folder|Top',
      'page:Folder/database:Table name|',
      'page:Folder/database:Table name/record:Row A|Text A',
      'page:Folder/database:Table name/record:Row B|Text B',
    ],
  },
  'a database elsewhere has the name of the folder': {
    files: {
      ...folder,
      [`Folder/Table name ${id('1')}_all.csv`]: table,
      ...rows('Folder/Board'),
      [`Other ${id('8')}.html`]: page('Other', ''),
      [`Other/Board ${id('9')}.html`]: page('Board', ''),
      [`Other/Board ${id('9')}_all.csv`]: table,
      ...rows('Other/Board', '4', '5'),
    },
    expected: [
      'page:Folder|Top',
      'page:Folder/database:Table name|',
      'page:Folder/database:Table name/record:Row A|Text A',
      'page:Folder/database:Table name/record:Row B|Text B',
      'page:Other|',
      'page:Other/database:Board|',
      'page:Other/database:Board/record:Row A|Text A',
      'page:Other/database:Board/record:Row B|Text B',
    ],
  },
  'the filtered table is there too': {
    files: {
      ...folder,
      [`Folder/Board ${id('1')}.html`]: page('Board', ''),
      [`Folder/Table name ${id('1')}.csv`]: csv('Row A,Open'),
      [`Folder/Table name ${id('1')}_all.csv`]: table,
      ...rows('Folder/Board'),
    },
    expected: [
      'page:Folder|Top',
      'page:Folder/database:Board|',
      'page:Folder/database:Board/record:Row A|Text A',
      'page:Folder/database:Board/record:Row B|Text B',
    ],
  },
  'the table has the name of the page': {
    files: {
      ...folder,
      [`Folder/Board ${id('1')}.html`]: page('Board', '<p>About</p>'),
      [`Folder/Board ${id('1')}_all.csv`]: table,
      ...rows('Folder/Board'),
    },
    expected: [
      'page:Folder|Top',
      'page:Folder/database:Board|',
      'page:Folder/database:Board/record:Row A|Text A',
      'page:Folder/database:Board/record:Row B|Text B',
    ],
  },
  'the table has another name': {
    files: {
      ...folder,
      [`Folder/Board ${id('1')}.html`]: page('Board', '<p>About</p>'),
      [`Folder/Table name ${id('1')}_all.csv`]: table,
      ...rows('Folder/Board'),
    },
    expected: [
      'page:Folder|Top',
      'page:Folder/database:Board|',
      'page:Folder/database:Board/record:Row A|Text A',
      'page:Folder/database:Board/record:Row B|Text B',
    ],
  },
  'the rows are in a folder named after the table': {
    files: {
      ...folder,
      [`Folder/Board ${id('1')}.html`]: page('Board', '<p>About</p>'),
      [`Folder/Table name ${id('1')}_all.csv`]: table,
      ...rows('Folder/Table name'),
    },
    expected: [
      'page:Folder|Top',
      'page:Folder/database:Board|',
      'page:Folder/database:Board/record:Row A|Text A',
      'page:Folder/database:Board/record:Row B|Text B',
    ],
  },
  'two databases of one name in a folder': {
    files: {
      ...folder,
      [`Folder/Board ${id('1')}.html`]: page('Board', ''),
      [`Folder/First table ${id('1')}_all.csv`]: table,
      ...rows('Folder/Board'),
      [`Folder/Board ${id('4')}.html`]: page('Board', ''),
      [`Folder/Second table ${id('4')}_all.csv`]: csv('Row C,Open'),
      [`Folder/Board 4444-4444/Row C ${id('5')}.html`]: page(
        'Row C',
        '<p>Text C</p>',
        'Open'
      ),
    },
    expected: [
      'page:Folder|Top',
      'page:Folder/database:Board|',
      'page:Folder/database:Board|',
      'page:Folder/database:Board/record:Row A|Text A',
      'page:Folder/database:Board/record:Row B|Text B',
      'page:Folder/database:Board/record:Row C|Text C',
    ],
  },
  'a database with two tables': {
    files: {
      ...folder,
      [`Folder/Board ${id('1')}.html`]: page('Board', ''),
      [`Folder/First table ${id('1')}_all.csv`]: table,
      [`Folder/Second table ${id('6')}_all.csv`]: csv('Row C,Open'),
      ...rows('Folder/Board'),
    },
    expected: [
      'page:Folder|Top',
      'page:Folder/database:Board|',
      'page:Folder/database:Board/record:Row A|Text A',
      'page:Folder/database:Board/record:Row B|Text B',
      'page:Folder/database:Second table|',
      'page:Folder/database:Second table/record:Row C|',
    ],
  },
  'a table without a page': {
    files: {
      ...folder,
      [`Folder/Table name ${id('1')}_all.csv`]: table,
      ...rows('Folder/Table name'),
    },
    expected: [
      'page:Folder|Top',
      'page:Folder/database:Table name|',
      'page:Folder/database:Table name/record:Row A|Text A',
      'page:Folder/database:Table name/record:Row B|Text B',
    ],
  },
};

/** Whether the pages in Folder/Board became the rows of a table beside it. */
const joined = async (
  t: TestContext,
  files: Files,
  parents?: ReadonlyMap<string, NotionParent>
) =>
  (
    await planned(
      t,
      [{ ...folder, ...rows('Folder/Board'), ...files }],
      parents
    )
  ).some((line) => line.includes('/record:') && line.includes('Text A'));
const beside = (name: string, digit: string, content = table) => ({
  [`Folder/${name} ${id(digit)}_all.csv`]: content,
});

test('a folder is joined only to the one table it can be of', async (t) => {
  assert.equal(await joined(t, beside('One', '1')), true);
  assert.equal(
    await joined(t, {
      ...beside('One', '1'),
      ...beside('Two', '6', csv('Else,Open', 'Other,Done')),
    }),
    true,
    'a table of other titles is no doubt'
  );
  assert.equal(
    await joined(t, { ...beside('One', '1'), ...beside('Two', '6') }),
    false,
    'two tables of the same titles'
  );
  assert.equal(
    await joined(t, {
      ...beside('One', '1'),
      ...beside('Two', '6', csv('Row A,Open', 'Other,Done')),
    }),
    false,
    'half of the titles are in another table'
  );
  assert.equal(
    await joined(t, {
      ...beside('One', '1'),
      ...rows('Folder/Copy', '4', '5'),
    }),
    false,
    'two folders of the same titles'
  );
});

test('a folder is not joined to a table of other titles', async (t) => {
  for (const content of [
    csv('Else,Open', 'Other,Done'),
    csv('Row A,Open', 'Other,Done'),
    csv('Row A,Open', 'Row B,Done', 'Row C,Done'),
  ])
    assert.equal(await joined(t, beside('One', '1', content)), false);
  assert.equal(
    await joined(t, {
      [`Elsewhere/One ${id('1')}_all.csv`]: table,
    }),
    false,
    'the table is in another folder'
  );
});

test('a folder is not joined where Notion names another owner', async (t) => {
  const parents = (owner: string) =>
    new Map<string, NotionParent>(
      ['2', '3'].map((row) => [
        id(row),
        { kind: 'database', parent: id(owner) },
      ])
    );
  assert.equal(await joined(t, beside('One', '1'), parents('1')), true);
  assert.equal(await joined(t, beside('One', '1'), parents('7')), false);
});

test('a table without an ID keeps its name', async (t) => {
  const plan = await planned(t, [{ 'Table_all.csv': table }]);
  assert(plan.some((line) => line.includes('/database:Table_all"')));
});

for (const [name, { files, expected, parents }] of Object.entries(cases))
  test(`one export gives the same as two: ${name}`, async (t) => {
    const single = await planned(t, [files], parents);
    assert.deepEqual(
      single
        .map((line) => {
          const { place, text } = JSON.parse(line);
          return place.replace('/page:Trial/', '') + '|' + text;
        })
        .filter((line) => !line.startsWith('/page:Trial|'))
        .sort(),
      [...expected].sort()
    );
    assert.deepEqual(single, await planned(t, [files, other], parents));
  });
