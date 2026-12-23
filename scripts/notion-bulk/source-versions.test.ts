import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import Zip from 'adm-zip';

import { YDoc } from '@colanode/crdt';

import { fingerprintZip } from './archive';
import { withArchiveSet } from './archive-set';
import {
  attributes,
  bodyMutations,
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';
import { buildPlan, planDifferences } from './plan';
import { mergeTables } from './source-tables';
import { buildSourceUnion } from './source-union';

// Everything here is invented.
const id = (digit: string) => digit.repeat(32);
const HOME = id('1'),
  TASKS = id('2'),
  FIRST = id('3'),
  SECOND = id('4'),
  NOTE = id('5'),
  THIRD = id('6');
const uuid = (value: string) =>
  value.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
const OLD = new Date(2026, 0, 10, 12),
  NEW = new Date(2026, 0, 14, 12);
type Files = Record<string, string>;

const page = (title: string, body: string, properties = '') =>
  `<header><h1 class="page-title">${title}</h1>${properties}</header><div class="page-body">${body}</div>`;
const props = (...rows: [name: string, type: string, value: string][]) =>
  '<table class="properties"><tbody>' +
  rows
    .map(
      ([name, type, value]) =>
        `<tr class="property-row property-row-${type}"><th>${name}</th><td>${value}</td></tr>`
    )
    .join('') +
  '</tbody></table>';

/** A workspace export: files apart, embedded databases only linked. */
const whole: Files = {
  [`Home ${HOME}.html`]: page(
    'Home',
    `<p>Hello</p><img src="attachments/${uuid(id('a'))}/map.png"><div id="${uuid(TASKS)}" class="collection-content"><h4 class="collection-title">Tasks</h4><a href="Home/Tasks%20${TASKS}_all.csv"><code>Tasks</code></a><br/></div>`
  ),
  [`attachments/${uuid(id('a'))}/map.png`]: 'map bytes',
  [`Home/Tasks ${TASKS}_all.csv`]:
    'Name,Owner,Estimate\nFirst,,3\nSecond,,5\nThird,,8\n',
  [`Home/Tasks/First ${FIRST}.html`]: page(
    'First',
    '<p>First body</p>',
    props(['Estimate', 'number', '3'])
  ),
  [`Home/Tasks/Second ${SECOND}.html`]: page(
    'Second',
    '<p>Second body</p>',
    props(['Estimate', 'number', '5'])
  ),
  [`Home/Tasks/Third ${THIRD}.html`]: page(
    'Third',
    '<p>Third body</p>',
    props(['Estimate', 'number', '8'])
  ),
  [`Home/Note ${NOTE}.html`]: page('Note', '<p>Note body</p>'),
};
/** The same pages exported alone: files beside them, the rows of one view,
 * and the columns a workspace export leaves out. */
const alone = (changes: Files = {}): Files => ({
  [`Home ${HOME}.html`]: page(
    'Home',
    `<p>Hello</p><img src="Home/map 1.png"><div id="${uuid(TASKS)}" class="collection-content"><h4 class="collection-title">Tasks</h4><div class="collection-content-wrapper"><table class="collection-content"><thead><tr><th>Name</th></tr></thead><tbody><tr><td><a href="Home/Tasks/First%20${FIRST}.html">First</a></td></tr></tbody></table></div></div>`
  ),
  'Home/map 1.png': 'map bytes',
  [`Home/Tasks ${TASKS}.csv`]:
    'Name,Owner,Estimate,Project\nSecond,Robin,5,Beta\nFirst,Alex,3,Alpha\n',
  [`Home/Tasks/First ${FIRST}.html`]: page(
    'First',
    '<p>First body</p>',
    props(['Estimate', 'number', '3'], ['Project', 'relation', 'Alpha'])
  ),
  [`Home/Tasks/Second ${SECOND}.html`]: page(
    'Second',
    '<p>Second body</p>',
    props(['Estimate', 'number', '5'], ['Project', 'relation', 'Beta'])
  ),
  ...changes,
});

async function planned(
  t: TestContext,
  exports: { files: Files; time: Date }[],
  check: (result: {
    summary: Awaited<ReturnType<typeof buildPlan>>;
    codes: Map<string, number>;
    at: (notionId: string) => PlannedNode;
    nodes: PlannedNode[];
    parent: (node: PlannedNode) => PlannedNode | undefined;
    text: (node: PlannedNode) => string;
    cells: (node: PlannedNode) => Record<string, unknown>;
  }) => void
) {
  const root = await mkdtemp(join(tmpdir(), 'source-versions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources: Awaited<ReturnType<typeof fingerprintZip>>[] = [];
  for (const [index, { files, time }] of exports.entries()) {
    const zip = new Zip();
    for (const [path, content] of Object.entries(files)) {
      zip.addFile(path, Buffer.from(content));
      zip.getEntry(path)!.header.time = time;
    }
    const path = join(root, index + '.zip');
    await writeFile(path, zip.toBuffer());
    sources.push(await fingerprintZip(path));
  }
  const output = join(root, 'output');
  await mkdir(output);
  await withCheckpoint(output, (db) =>
    withArchiveSet(
      sources,
      root,
      { maxEntries: 1000, maxExpandedBytes: 1024 ** 2 },
      async (archive) => {
        const summary = await buildPlan(
          db,
          archive,
          'Trial',
          undefined,
          undefined,
          false,
          undefined,
          await buildSourceUnion(archive)
        );
        const nodes = db
          .prepare('SELECT * FROM nodes')
          .all() as unknown as PlannedNode[];
        const codes = new Map<string, number>();
        for (const { code } of planDifferences(summary))
          codes.set(code, (codes.get(code) ?? 0) + 1);
        check({
          summary,
          codes,
          nodes,
          at: (notionId) => {
            const found = nodes.filter(({ path }) => path.includes(notionId));
            const own = found.filter(({ path }) =>
              path.replace(/(?:_all)?\.\w+$/, '').endsWith(notionId)
            );
            assert.equal(own.length, 1, 'one node for ' + notionId);
            return own[0]!;
          },
          parent: (node) =>
            nodes.find(
              ({ id }) =>
                id === (attributes(node) as { parentId?: string }).parentId
            ),
          text: (node) =>
            JSON.stringify(
              new YDoc(
                [...bodyMutations(db, node.id)].map(({ data }) => data.data)
              ).getObject()
            ),
          cells: (node) => {
            const { fields, databaseId } = attributes(node) as unknown as {
              fields: Record<string, { value: unknown }>;
              databaseId: string;
            };
            const database = attributes(
              nodes.find(({ id }) => id === databaseId)!
            ) as unknown as { fields: Record<string, { name: string }> };
            return Object.fromEntries(
              Object.entries(fields).map(([key, { value }]) => [
                database.fields[key]!.name,
                value,
              ])
            );
          },
        });
      }
    )
  );
}

test('exports that differ only in form give one page, and every row and value', async (t) => {
  for (const times of [
    [OLD, NEW],
    [NEW, OLD],
    [OLD, OLD],
  ] as const)
    await t.test(times.map((time) => time.getDate()).join(), (t) =>
      planned(
        t,
        [
          { files: whole, time: times[0] },
          { files: alone(), time: times[1] },
        ],
        ({ summary, codes, at, nodes, parent, text, cells }) => {
          assert.deepEqual(summary.sourceConflicts, []);
          assert.deepEqual(summary.sourceVersions, []);
          assert.deepEqual(
            [summary.databases, summary.records, summary.attachments],
            [1, 3, 1]
          );
          assert.deepEqual(summary.rowBodyDifferences, []);
          assert.deepEqual(summary.unresolvedParents, []);
          assert.equal(parent(at(TASKS))?.id, at(HOME).id);
          for (const [row, body] of [
            [FIRST, 'First body'],
            [SECOND, 'Second body'],
            [THIRD, 'Third body'],
          ] as const) {
            assert.equal(attributes(at(row)).type, 'record');
            assert.match(text(at(row)), new RegExp(body));
          }
          assert.equal(cells(at(FIRST)).Owner, 'Alex');
          assert.equal(cells(at(SECOND)).Owner, 'Robin');
          assert.equal(cells(at(FIRST)).Project, 'Alpha');
          assert.equal(cells(at(THIRD)).Project, '');
          assert.equal(codes.get('source-rows-joined'), 1);
          assert.equal(
            nodes.filter((node) => attributes(node).type === 'record').length,
            3
          );
        }
      )
    );
});

test("a database's own page may hold its table, or a link to its rows", (t) =>
  planned(
    t,
    [
      {
        files: {
          ...whole,
          [`Home/Tasks ${TASKS}.html`]: page(
            'Tasks',
            `<a href="Tasks%20${TASKS}_all.csv"><code>Tasks_all.csv</code></a><br/><div><b>Metadata: Filters &amp; Sorts</b><table><tbody><tr><td>Name</td></tr></tbody></table></div>`
          ),
        },
        time: OLD,
      },
      {
        files: alone({
          [`Home/Tasks ${TASKS}.html`]: page(
            'Tasks',
            '<div class="collection-content-wrapper"><table class="collection-content"><thead><tr><th>Name</th></tr></thead><tbody><tr><td>First</td></tr></tbody></table></div><br/><br/>'
          ),
        }),
        time: NEW,
      },
    ],
    ({ summary }) => {
      assert.deepEqual(summary.sourceConflicts, []);
      assert.deepEqual(summary.sourceVersions, []);
      assert.deepEqual([summary.databases, summary.records], [1, 3]);
      assert.deepEqual(summary.rowBodyDifferences, []);
    }
  ));

test('rows are found in the folder of a database page not named like its CSV', (t) =>
  planned(
    t,
    [
      {
        files: {
          [`Home ${HOME}.html`]: page('Home', '<p>Hello</p>'),
          [`Home/Tasks ${TASKS}_all.csv`]: 'Name\nFirst\nSecond\n',
          [`Home/Work list ${TASKS}.html`]: page(
            'Work list',
            `<a href="Tasks%20${TASKS}_all.csv"><code>Tasks_all.csv</code></a><br/>`
          ),
          [`Home/Work list/First ${FIRST}.html`]: page('First', '<p>One</p>'),
          [`Home/Work list/Second ${SECOND}.html`]: page(
            'Second',
            '<p>Two</p>'
          ),
        },
        time: OLD,
      },
      {
        files: { [`Note ${NOTE}.html`]: page('Note', '<p>Note</p>') },
        time: NEW,
      },
    ],
    ({ summary, at }) => {
      assert.deepEqual([summary.databases, summary.records], [1, 2]);
      for (const row of [FIRST, SECOND])
        assert.equal(attributes(at(row)).type, 'record');
    }
  ));

test('a table that does not say whose rows it shows takes none from their database', (t) =>
  planned(
    t,
    [
      {
        files: {
          ...whole,
          [`Home/Tasks/First ${FIRST}.html`]: page(
            'First',
            '<p>First body</p>'
          ),
          [`Home/Note ${NOTE}.html`]: page(
            'Note',
            `<a href="Tasks%20${TASKS}_all.csv"><code>Tasks_all.csv</code></a><br/>`
          ),
        },
        time: OLD,
      },
      {
        files: {
          [`Note ${NOTE}.html`]: page(
            'Note',
            `<div class="collection-content-wrapper"><table class="collection-content"><thead><tr><th>Name</th></tr></thead><tbody><tr id="${uuid(FIRST)}"><td class="cell-title"><a href="https://app.notion.com/p/First-${FIRST}?pvs=21">First</a></td></tr></tbody></table></div>`
          ),
        },
        time: NEW,
      },
    ],
    ({ summary, at, parent, text }) => {
      assert.equal(summary.sourceVersions!.length, 1);
      assert.deepEqual([summary.databases, summary.records], [1, 3]);
      assert.equal(attributes(at(FIRST)).type, 'record');
      assert.match(text(at(FIRST)), /First body/);
      assert.equal(parent(at(FIRST))?.id, at(TASKS).id);
    }
  ));

test('an edited page is taken from the later export, whichever is listed first', async (t) => {
  const edited = alone({
    [`Home/Note ${NOTE}.html`]: page('Note', '<p>Edited body</p>'),
  });
  for (const [first, second, expected, other] of [
    [OLD, NEW, 'Edited body', 'Note body'],
    [NEW, OLD, 'Note body', 'Edited body'],
  ] as const)
    await t.test(expected, (t) =>
      planned(
        t,
        [
          { files: whole, time: first },
          { files: edited, time: second },
        ],
        ({ summary, codes, at, parent, text }) => {
          assert.deepEqual(summary.sourceConflicts, []);
          assert.equal(summary.sourceVersions!.length, 1);
          assert.equal(codes.get('source-newer-used'), 1);
          assert.match(text(at(NOTE)), new RegExp(expected));
          assert.doesNotMatch(text(at(NOTE)), new RegExp(other));
          assert.equal(parent(at(NOTE))?.id, at(HOME).id);
        }
      )
    );
});

test('different pages of the same time are held as before', (t) =>
  planned(
    t,
    [
      { files: whole, time: OLD },
      {
        files: alone({
          [`Home/Note ${NOTE}.html`]: page('Note', '<p>Edited body</p>'),
        }),
        time: OLD,
      },
    ],
    ({ summary }) => {
      assert.equal(summary.sourceConflicts!.length, 1);
      assert.equal(summary.sourceConflicts![0]!.reason, 'content-conflict');
      assert.equal(summary.sourceConflicts![0]!.id, NOTE);
    }
  ));

test('an edited or renamed row keeps its database, and one body per row', (t) =>
  planned(
    t,
    [
      { files: whole, time: OLD },
      {
        files: {
          ...Object.fromEntries(
            Object.entries(alone()).filter(([path]) => !path.includes(FIRST))
          ),
          [`Home/Tasks ${TASKS}.csv`]:
            'Name,Owner,Estimate,Project\nSecond,Robin,13,Beta\nRenamed,Alex,3,Alpha\n',
          [`Home/Tasks/Renamed ${FIRST}.html`]: page(
            'Renamed',
            '<p>First body, longer</p>',
            props(['Estimate', 'number', '3'])
          ),
          [`Home/Tasks/Second ${SECOND}.html`]: page(
            'Second',
            '<p>Second body</p>',
            props(['Estimate', 'number', '13'])
          ),
        },
        time: NEW,
      },
    ],
    ({ summary, at, text, cells }) => {
      assert.deepEqual(summary.sourceConflicts, []);
      assert.equal(summary.records, 3);
      assert.deepEqual(summary.rowBodyDifferences, []);
      assert.equal(
        (attributes(at(FIRST)) as { name?: string }).name,
        'Renamed'
      );
      assert.match(text(at(FIRST)), /First body, longer/);
      assert.equal(cells(at(SECOND)).Estimate, 13);
      assert.equal(summary.sourceTables![0]!.added, 0);
      assert.equal(summary.sourceTables![0]!.changed, 2);
    }
  ));

test('a file under a folder whose name has a # is the same file', (t) =>
  planned(
    t,
    [
      {
        files: {
          [`Plans ${NOTE}.html`]: page('Plans', '<img src="files/a.png">'),
          'files/a.png': 'same bytes',
          [`Other ${HOME}.html`]: page('Other', '<p>Other</p>'),
        },
        time: OLD,
      },
      {
        files: {
          [`Plans ${NOTE}.html`]: page('Plans', '<img src="#1%20Plans/a.png">'),
          '#1 Plans/a.png': 'same bytes',
        },
        time: NEW,
      },
    ],
    ({ summary }) => {
      assert.deepEqual(summary.sourceConflicts, []);
      assert.deepEqual(summary.sourceVersions, []);
      assert.equal(summary.attachments, 1);
    }
  ));

const table = (whole: boolean, modified: number | undefined, text: string) => ({
  whole,
  modified,
  weight: 0,
  rows: text.split('\n').map((line) => line.split('|')),
});

test('rows are matched by all they show, and never by order', () => {
  const merged = mergeTables([
    table(true, 1, 'Name|Kind|Owner\nTwin|A|\nTwin|B|\nSame|C|\nSame|C|'),
    table(false, 2, 'Name|Kind|Owner\nTwin|B|Robin\nTwin|A|Alex\nSame|C|Kim'),
  ]);
  assert.deepEqual(merged.rows.slice(1, 3), [
    ['Twin', 'A', 'Alex'],
    ['Twin', 'B', 'Robin'],
  ]);
  assert.deepEqual(merged.rows.slice(3), [
    ['Same', 'C', ''],
    ['Same', 'C', ''],
  ]);
  assert.deepEqual([merged.added, merged.unplaced], [0, 1]);
});

test('a row only one export has is kept, and a blank never replaces a value', () => {
  const merged = mergeTables([
    table(true, 1, 'Name|Kind\nFirst|A\nSecond|B'),
    table(false, 2, 'Name|Kind|Extra\nFirst||x\nThird|C|y'),
  ]);
  assert.deepEqual(merged.rows, [
    ['Name', 'Kind', 'Extra'],
    ['First', 'A', 'x'],
    ['Second', 'B', ''],
    ['Third', 'C', 'y'],
  ]);
  assert.deepEqual([merged.added, merged.changed], [1, 0]);
});

test('links to one page are one value, however each export names it', () => {
  const versions = [
    table(true, 1, `Name|Notes\nPlan|See Untitled (../a%20${NOTE}.html)`),
    table(
      false,
      1,
      `Name|Notes\nPlan|See Guide (https://app.notion.com/p/Guide-${NOTE}?pvs=21)`
    ),
  ];
  assert.equal(mergeTables(versions).undecided, false);
  versions[1]!.rows[1]![1] = 'Something else';
  assert.equal(mergeTables(versions).undecided, true);
});

test('a file is not moved to a table that cannot reach it', () => {
  const merged = mergeTables([
    table(true, 1, 'Name|File\nPlan|../attachments/1/plan.pdf'),
    table(false, 2, 'Name|File\nPlan|Plan/plan 1.pdf'),
  ]);
  assert.equal(merged.rows[1]![1], '../attachments/1/plan.pdf');
  assert.equal(merged.undecided, false);
});
