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
import { assertSourceRoundTrip } from './testing-source-roundtrip';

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
  }) => void,
  prefer: number[] = []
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
          await buildSourceUnion(
            archive,
            undefined,
            prefer.map((index) => sources[index]!.sha256)
          )
        );
        const nodes = db
          .prepare('SELECT * FROM nodes')
          .all() as unknown as PlannedNode[];
        const codes = new Map<string, number>();
        for (const { code } of planDifferences(summary))
          codes.set(code, (codes.get(code) ?? 0) + 1);
        await assertSourceRoundTrip(
          db,
          archive,
          summary.rootId,
          !!summary.sourceConflicts?.length
        );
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

test('identical visible and technical CSV sets give the same rows as one source and replay without writes', async (t) => {
  const files: Files = {
    ['Tasks ' + TASKS + '.csv']: 'Name\nB\nA\n',
    ['Tasks ' + TASKS + '_all.csv']: 'Name,Extra\nA,1\nB,2\nC,3\n',
  };
  let baseline: string | undefined;
  const check = ({
    summary,
    nodes,
  }: Parameters<Parameters<typeof planned>[2]>[0]) => {
    assert.deepEqual(summary.sourceConflicts, []);
    assert.equal(summary.records, 3);
    const records = nodes
      .map((node) => attributes(node))
      .filter((node) => node.type === 'record')
      .map((node) => ({ name: node.name, fields: node.fields }));
    const names = records.map((row) => row.name);
    assert.deepEqual(names, ['B', 'A', 'C']);
    const projected = JSON.stringify(
      records.map((row) => ({
        name: row.name,
        values: Object.values(row.fields ?? {}),
      }))
    );
    if (baseline) assert.equal(projected, baseline);
    else baseline = projected;
  };
  await planned(t, [{ files, time: OLD }], check);
  for (const reverse of [false, true]) {
    const sources = [
      { files, time: OLD },
      { files, time: NEW },
    ];
    if (reverse) sources.reverse();
    await planned(t, sources, check);
  }
  const changed = {
    ...files,
    ['Tasks ' + TASKS + '_all.csv']: 'Name,Extra\nA,1\nB,CHANGED\nC,3\n',
  };
  await planned(
    t,
    [
      { files, time: OLD },
      { files: changed, time: NEW },
    ],
    ({ summary }) =>
      assert.ok(summary.sourceConflicts?.some((c) => c.id === TASKS))
  );
  const attachment = {
    ...files,
    ['Tasks ' + TASKS + '_all.csv']:
      'Name,File\nA,files/a.png\nB,files/b.png\n',
  };
  await planned(
    t,
    [
      { files: attachment, time: OLD },
      {
        files: { ...attachment, 'files/a.png': 'different source bytes' },
        time: NEW,
      },
    ],
    ({ summary }) =>
      assert.ok(summary.sourceConflicts?.some((c) => c.id === TASKS))
  );
});

test('equal CSV sets accept ordinary scalars and folder differences while attachment bytes remain checked', async (t) => {
  const pair = (
    folder: string,
    fileValue = 'files/a.png',
    extra: Files = {}
  ): Files => ({
    [folder + '/Tasks ' + TASKS + '.csv']: 'Name\nB\nA\n',
    [folder + '/Tasks ' + TASKS + '_all.csv']:
      'Name,Amount,Date,URL,Label,Relation,File\nA,3.5,2026/01/01,https://example.com,確認(済),' +
      linked(FIRST) +
      ',' +
      fileValue +
      '\nB,2,2026/01/02,https://www.notion.so/' +
      SECOND +
      ',確認(済),' +
      linked(SECOND) +
      ',' +
      fileValue +
      '\n',
    ...extra,
  });
  const check = ({ summary }: Parameters<Parameters<typeof planned>[2]>[0]) => {
    assert.deepEqual(summary.sourceConflicts, []);
    assert.equal(summary.records, 2);
  };
  await planned(
    t,
    [
      { files: pair('Workspace'), time: OLD },
      { files: pair('Standalone'), time: NEW },
    ],
    check
  );
  await planned(
    t,
    [
      {
        files: pair('Workspace', 'files/a.png', {
          'Workspace/files/a.png': 'same bytes',
        }),
        time: OLD,
      },
      {
        files: pair('Standalone', 'files/a.png', {
          'Standalone/files/a.png': 'same bytes',
        }),
        time: NEW,
      },
    ],
    check
  );
  for (const other of [{}, { 'Standalone/files/a.png': 'different bytes' }])
    await planned(
      t,
      [
        {
          files: pair('Workspace', 'files/a.png', {
            'Workspace/files/a.png': 'same bytes',
          }),
          time: OLD,
        },
        { files: pair('Standalone', 'files/a.png', other), time: NEW },
      ],
      ({ summary }) =>
        assert.ok(summary.sourceConflicts?.some((c) => c.id === TASKS))
    );
  await planned(
    t,
    [
      {
        files: pair('Workspace', 'files/a#1.png', {
          'Workspace/files/a#1.png': 'same bytes',
        }),
        time: OLD,
      },
      {
        files: pair('Standalone', 'files/a#1.png', {
          'Standalone/files/a#1.png': 'different bytes',
        }),
        time: NEW,
      },
    ],
    ({ summary }) =>
      assert.ok(summary.sourceConflicts?.some((c) => c.id === TASKS))
  );
});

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

test('a verified home reference and explicit-ID table share one complete CSV without guessing', async (t) => {
  const csv =
    'Name,Stage,Body page\nFirst,Ready,First (https://www.notion.so/' +
    FIRST +
    ')\n';
  const ref =
    '<div id="' +
    TASKS +
    '" class="collection-content"><h4 class="collection-title">Tasks</h4><a href="Tasks ' +
    TASKS +
    '.csv"><code>Tasks</code></a><br/></div>';
  const body =
    '<div id="' +
    TASKS +
    '" class="collection-content"><h4 class="collection-title">Tasks</h4><div class="collection-content-wrapper"><table class="collection-content"><tr><th>Name</th><th>Stage</th></tr><tr id="' +
    FIRST +
    '"><td>First</td><td>Ready</td></tr></table></div></div>';
  const files = (markup: string): Files => ({
    ['Home ' + HOME + '.html']: page('Home', markup),
    ['Tasks ' + TASKS + '.csv']: csv,
    ['Tasks ' + TASKS + '/First ' + FIRST + '.html']: page(
      'First',
      '<p>Body sentinel</p>'
    ),
  });
  for (const reverse of [false, true]) {
    const sources = [
      { files: files(ref), time: OLD },
      { files: files(body), time: NEW },
    ];
    if (reverse) sources.reverse();
    await planned(t, sources, ({ summary, at, text }) => {
      assert.deepEqual(summary.sourceConflicts, []);
      assert.equal(summary.records, 1);
      assert.match(text(at(FIRST)), /Body sentinel/);
    });
  }
  for (const changed of [
    body.replace('Ready', 'Draft'),
    body.replace(FIRST, SECOND),
    body.replace('</h4>', '<span>Unknown</span></h4>'),
    body.replace('</div></div>', '<p>Unknown</p></div></div>'),
  ])
    await planned(
      t,
      [
        { files: files(ref), time: OLD },
        { files: files(changed), time: NEW },
      ],
      ({ summary }) =>
        assert.ok(summary.sourceConflicts?.some((c) => c.id === HOME))
    );
  const missing = files(body);
  delete missing['Tasks ' + TASKS + '.csv'];
  await planned(
    t,
    [
      { files: files(ref), time: OLD },
      { files: missing, time: NEW },
    ],
    ({ summary }) =>
      assert.ok(summary.sourceConflicts?.some((c) => c.id === HOME))
  );
});

test('different forms, edited pages and properties stay held at every ZIP time', async (t) => {
  const scenarios = [
    [whole, alone()],
    [
      { ['Note ' + NOTE + '.html']: page('Note', '<p>Old</p>') },
      { ['Note ' + NOTE + '.html']: page('Note', '<p>New</p>') },
    ],
    [
      {
        ['Note ' + NOTE + '.html']: page(
          'Note',
          '<p>Body</p>',
          props(['Stage', 'text', 'Old'])
        ),
      },
      {
        ['Note ' + NOTE + '.html']: page(
          'Note',
          '<p>Body</p>',
          props(['Stage', 'text', 'New'])
        ),
      },
    ],
  ];
  for (const files of scenarios)
    for (const times of [
      [OLD, NEW],
      [NEW, OLD],
      [OLD, OLD],
    ])
      await planned(
        t,
        files.map((files, i) => ({ files, time: times[i]! })),
        ({ summary }) => {
          assert.ok(summary.sourceConflicts?.length);
          assert.deepEqual(summary.sourceVersions, []);
        }
      );
});
test('embedded targets, settings and table-only rows remain in fingerprints', async (t) => {
  const wrap = (body: string) =>
    page(
      'Note',
      '<div id="' + TASKS + '" class="collection-content">' + body + '</div>'
    );
  const pairs = [
    [
      wrap('<a href="Tasks ' + TASKS + '.html">Tasks</a>'),
      wrap('<a href="Other ' + HOME + '.html">Other</a>'),
    ],
    [wrap('<p>Filter Old</p>'), wrap('<p>Filter New</p>')],
    [
      wrap('<a href="Missing.html">Missing</a>'),
      wrap(
        '<table class="collection-content"><tr><th>Name</th></tr><tr><td>Unique row</td></tr></table>'
      ),
    ],
  ];
  for (const pair of pairs)
    await planned(
      t,
      pair.map((body, i) => ({
        files: { ['Note ' + NOTE + '.html']: body },
        time: i ? NEW : OLD,
      })),
      ({ summary }) =>
        assert.ok(summary.sourceConflicts?.some((c) => c.id === NOTE))
    );
});
test('a later missing attachment cannot discard the old original', async (t) => {
  await planned(
    t,
    [
      {
        files: {
          ['Note ' + NOTE + '.html']: page('Note', '<img src="files/a.png">'),
          'files/a.png': 'original bytes',
        },
        time: OLD,
      },
      {
        files: {
          ['Note ' + NOTE + '.html']: page('Note', '<img src="files/a.png">'),
        },
        time: NEW,
      },
    ],
    ({ summary }) =>
      assert.ok(summary.sourceConflicts?.some((c) => c.id === NOTE))
  );
});
const table = (rows: string[][], modified = 1) => ({
  whole: true,
  weight: 0,
  modified,
  rows,
});
const linked = (id: string) => 'Row (https://www.notion.so/' + id + ')';
test('explicit row scalar supplements survive plan apply verify and replay without duplicating rows', async (t) => {
  const files = (
    owner: string,
    reference = 'https://www.notion.so/' + FIRST
  ): Files => ({
    ['Tasks ' + TASKS + '.csv']:
      'Name,Body page,Owner\nTwin,Twin (' + reference + '),' + owner + '\n',
    ['Tasks ' + TASKS + '/Twin ' + FIRST + '.html']: page(
      'Twin',
      '<p>Row sentinel</p>',
      props(['Owner', 'text', ''])
    ),
  });
  for (const reference of [
    'https://www.notion.so/' + FIRST,
    'Tasks ' + TASKS + '/Twin ' + FIRST + '.html',
  ])
    for (const reverse of [false, true]) {
      const sources = [
        { files: files('', reference), time: NEW },
        { files: files('Alex', reference), time: OLD },
      ];
      if (reverse) sources.reverse();
      await planned(t, sources, ({ summary, at, cells, text }) => {
        assert.deepEqual(summary.sourceConflicts, []);
        assert.equal(summary.records, 1);
        assert.equal(cells(at(FIRST)).Owner, 'Alex');
        assert.match(text(at(FIRST)), /Row sentinel/);
      });
    }
  for (const reference of [
    'https://example.test/' + FIRST,
    'missing/Twin ' + FIRST + '.html',
    'javascript:' + FIRST,
  ])
    await planned(
      t,
      [
        { files: files('', reference), time: OLD },
        { files: files('Alex', reference), time: NEW },
      ],
      ({ summary }) => assert.ok(summary.sourceConflicts?.length)
    );
});

test('arbitrary external URLs and unverified relative paths cannot identify rows or enable the embed fold', async (t) => {
  for (const reference of [
    'https://example.test/' + FIRST,
    'Missing ' + FIRST + '.html',
    'file:///tmp/' + FIRST,
  ]) {
    const rows = (owner: string) =>
      table([
        ['Name', 'Body page', 'Owner'],
        ['Twin', 'Open (' + reference + ')', owner],
      ]);
    assert.equal(mergeTables([rows(''), rows('Alex')]).undecided, true);
  }
  const csv =
    'Name,Body page\nFirst,Open (https://example.test/' + FIRST + ')\n';
  const ref = page(
    'Home',
    '<div id="' +
      TASKS +
      '" class="collection-content"><h4 class="collection-title">Tasks</h4><a href="Tasks ' +
      TASKS +
      '.csv"><code>Tasks</code></a><br/></div>'
  );
  const body = page(
    'Home',
    '<div id="' +
      TASKS +
      '" class="collection-content"><h4 class="collection-title">Tasks</h4><div class="collection-content-wrapper"><table class="collection-content"><tr><th>Name</th></tr><tr id="' +
      FIRST +
      '"><td>First</td></tr></table></div></div>'
  );
  await planned(
    t,
    [ref, body].map((markup, index) => ({
      files: {
        ['Home ' + HOME + '.html']: markup,
        ['Tasks ' + TASKS + '.csv']: csv,
      },
      time: index ? NEW : OLD,
    })),
    ({ summary }) =>
      assert.ok(summary.sourceConflicts?.some((c) => c.id === HOME))
  );
});

test('explicit row IDs allow scalar empty-cell fills independently of order and ZIP time', () => {
  const a = table(
    [
      ['Name', 'Body page', 'Owner'],
      ['Twin', linked(FIRST), ''],
    ],
    100
  );
  const b = table(
    [
      ['Name', 'Body page', 'Owner'],
      ['Twin', linked(FIRST), 'Alex'],
    ],
    1
  );
  for (const versions of [
    [a, b],
    [b, a],
  ]) {
    const merged = mergeTables(versions);
    assert.equal(merged.undecided, false);
    assert.equal(merged.rows[1]![2], 'Alex');
  }
});
test('different IDs under one title and unproven row matches remain held', () => {
  for (const pair of [
    [
      table([
        ['Name', 'Body page'],
        ['Twin', linked(FIRST)],
      ]),
      table(
        [
          ['Name', 'Body page'],
          ['Twin', linked(SECOND)],
        ],
        2
      ),
    ],
    [
      table([
        ['Name', 'Owner'],
        ['Twin', ''],
      ]),
      table(
        [
          ['Name', 'Owner'],
          ['Twin', 'Alex'],
        ],
        2
      ),
    ],
  ])
    assert.equal(mergeTables(pair).undecided, true);
});
test('nonempty conflicts, repeated columns and three-source added-column conflicts ignore times', () => {
  for (const versions of [
    [
      table([
        ['Name', 'Body page', 'Owner'],
        ['Twin', linked(FIRST), 'Alex'],
      ]),
      table(
        [
          ['Name', 'Body page', 'Owner'],
          ['Twin', linked(FIRST), 'Robin'],
        ],
        2
      ),
    ],
    [
      table(
        [
          ['Name', 'Body page'],
          ['Twin', linked(FIRST)],
        ],
        100
      ),
      table(
        [
          ['Name', 'Body page', 'Extra'],
          ['Twin', linked(FIRST), 'one'],
        ],
        1
      ),
      table(
        [
          ['Name', 'Body page', 'Extra'],
          ['Twin', linked(FIRST), 'two'],
        ],
        2
      ),
    ],
    [
      table([
        ['Name', 'Owner', 'Owner'],
        ['Twin', '', ''],
      ]),
      table(
        [
          ['Name', 'Owner'],
          ['Twin', 'Alex'],
        ],
        2
      ),
    ],
    [
      table([
        ['Name', 'Body page'],
        ['Twin', linked(FIRST)],
      ]),
      table(
        [
          ['Title', 'Body page'],
          ['Twin', linked(FIRST)],
        ],
        2
      ),
    ],
  ])
    assert.equal(mergeTables(versions).undecided, true);
});
test('attachments cannot be transplanted across archive contexts', () => {
  assert.equal(
    mergeTables([
      table([
        ['Name', 'Body page', 'File'],
        ['Twin', linked(FIRST), '../old/a.png'],
      ]),
      table(
        [
          ['Name', 'Body page', 'File'],
          ['Twin', linked(FIRST), '../new/a.png'],
        ],
        2
      ),
    ]).undecided,
    true
  );
});

test('a preferred export supplies the differing copies and reports what it lacks', async (t) => {
  const exports = [
    { files: whole, time: OLD },
    {
      files: alone({
        [`Note ${NOTE}.html`]: page('Note', '<p>Rewritten note</p>'),
        [`Home/Tasks ${TASKS}.csv`]:
          'Name,Owner,Estimate\nSecond,Robin,6\nFirst,Alex,4\n',
      }),
      time: NEW,
    },
  ];
  await planned(t, exports, ({ summary }) =>
    assert.ok(summary.sourceConflicts?.some((c) => c.id === NOTE))
  );
  for (const [prefer, note, rows, estimate] of [
    [0, 'Note body', 3, 3],
    [1, 'Rewritten note', 2, 4],
  ] as const)
    await planned(
      t,
      exports,
      ({ summary, codes, at, nodes, parent, text, cells }) => {
        assert.deepEqual(summary.sourceConflicts, []);
        assert.ok(codes.get('source-preferred-used'));
        assert.match(text(at(NOTE)), new RegExp(note));
        // The page exported alone still goes under the page it is in.
        assert.equal(parent(at(NOTE))?.id, at(HOME).id);
        const records = nodes.filter(
          (node) => attributes(node).type === 'record'
        );
        assert.equal(records.length, rows);
        const first = records.find((node) => attributes(node).name === 'First');
        assert.equal(Number(cells(first!).Estimate), estimate);
        // One view's table does not say which page is its row, with either
        // export. The page is kept beside the table then.
        const body = nodes.filter((node) => text(node).includes('First body'));
        assert.equal(body.length, 1);
        assert.equal(body[0] === first, prefer === 0);
        const table = planDifferences(summary).find(
          (item) =>
            item.code === 'source-preferred-used' &&
            item.source?.path.endsWith('.csv')
        );
        // Only the whole export lists the third row.
        assert.equal(table?.count, prefer === 1 ? 1 : undefined);
        const third = nodes.filter(({ path }) => path.includes(THIRD));
        assert.equal(third.length, 1);
        assert.match(text(third[0]!), /Third body/);
      },
      [prefer]
    );
});

test('rows and columns left out are reported, with repeated and hidden rows', async (t) => {
  const table = (rows: string[]) => 'Name,Estimate\n' + rows.join('\n') + '\n';
  const file = `Tasks ${TASKS}`;
  await planned(
    t,
    [
      {
        files: {
          [file + '.csv']: table(['Same,1']),
          [file + '_all.csv']: table(['Same,1', 'Hidden,2']),
        },
        time: OLD,
      },
      {
        files: {
          [file + '.csv']:
            'Name,Estimate,Stage\nSame,3,Draft\nSame,4,\n,5,\n,6,\n',
        },
        time: NEW,
      },
    ],
    ({ summary }) => {
      assert.deepEqual(summary.sourceConflicts, []);
      // One more "Same" and two without a title. The hidden row is used.
      assert.equal(summary.sourceVersions?.[0]?.unusedRows, 3);
      assert.equal(summary.records, 2);
      assert.deepEqual(summary.sourceVersions?.[0]?.unusedColumns, ['Stage']);
      const { message } = planDifferences(summary).find(
        (item) => item.code === 'source-preferred-used'
      )!;
      assert.match(message, /columns only in the others .*: Stage/);
    },
    [0]
  );
});

test('a page moved into its former child does not make a cycle', async (t) => {
  await planned(
    t,
    [
      {
        files: {
          [`Note ${NOTE}.html`]: page('Note', '<p>Old note</p>'),
          [`Note/Home ${HOME}.html`]: page('Home', '<p>Old home</p>'),
        },
        time: OLD,
      },
      {
        files: {
          [`Home ${HOME}.html`]: page('Home', '<p>New home</p>'),
          [`Home/Note ${NOTE}.html`]: page('Note', '<p>New note</p>'),
        },
        time: NEW,
      },
    ],
    ({ summary, at, parent, text }) => {
      assert.deepEqual(summary.sourceConflicts, []);
      assert.equal(parent(at(NOTE))?.id, at(HOME).id);
      assert.notEqual(parent(at(HOME))?.id, at(NOTE).id);
      assert.match(text(at(HOME)), /New home/);
    },
    [1]
  );
});

test('a relation that only another export lists is held to the same rule', async (t) => {
  const LOST = id('7'),
    GONE = id('8');
  const lost = (properties: string) =>
    page('Lost', '<p>Lost body</p>', properties);
  const shared = {
    [`Note ${NOTE}.html`]: page('Note', '<p>Note body</p>'),
  };
  const related =
    `<a href="Elsewhere/Note%20${NOTE}.html">Note</a>` +
    `<a href="Private/Secret%20${GONE}.html">Secret</a>`;
  await planned(
    t,
    [
      {
        files: {
          ...shared,
          [`Lost ${LOST}.html`]: lost(
            props(['State', 'text', 'Open'], ['Related', 'relation', related])
          ),
        },
        time: OLD,
      },
      {
        files: {
          ...shared,
          [`Lost ${LOST}.html`]: lost(props(['State', 'text', 'Open'])),
        },
        time: NEW,
      },
    ],
    ({ summary, at, text }) => {
      const written = text(at(LOST));
      assert.match(written, /Related/);
      assert(written.includes(at(NOTE).id));
      assert(!written.includes('Secret') && !written.includes(GONE));
      assert.deepEqual(
        summary.relationsWithheld.map(({ name, target }) => [name, target]),
        [['Related', 'Secret']]
      );
    },
    [1, 0]
  );
});
