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
import { buildPlan } from './plan';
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
async function planned(t: TestContext, exports: Files[]) {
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
        undefined,
        false,
        undefined,
        joined ? undefined : await buildSourceUnion(archive)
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

const cases: Record<string, { files: Files; expected: string[] }> = {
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

for (const [name, { files, expected }] of Object.entries(cases))
  test(`one export gives the same as two: ${name}`, async (t) => {
    const single = await planned(t, [files]);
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
    assert.deepEqual(single, await planned(t, [files, other]));
  });
