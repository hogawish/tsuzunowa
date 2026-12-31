import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import Zip from 'adm-zip';

import type { DatabaseViewAttributes } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import { fingerprintZip, withArchive, type ArchiveFile } from './archive';
import { withArchiveSet } from './archive-set';
import {
  attributes,
  bodyMutations,
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';
import { buildPlan, IMPORT_RESERVATION, planDifferences } from './plan';
import { buildSourceUnion } from './source-union';

// Everything here is invented.
const id = (digit: string) => digit.repeat(32);
const HOME = id('1'),
  TASKS = id('2'),
  BOARD = id('3'),
  ROW = id('4'),
  OTHER = id('5'),
  ITEMS = id('6'),
  THING = id('7'),
  BLOCK = id('b'),
  EXPORT = 'Export-00000000-0000-4000-8000-000000000001',
  SINGLE = 'ExportBlock-00000000-0000-4000-8000-000000000002';
const uuid = (value: string) =>
  value.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
const limits = { maxEntries: 1000, maxExpandedBytes: 1024 ** 2 };
type Files = Record<string, string>;

const page = (body: string, header = '') =>
  `<header>${header}</header><div class="page-body">${body}</div>`;
const row = (properties: [name: string, type: string, value: string][]) =>
  '<table class="properties"><tbody>' +
  properties
    .map(
      ([name, type, value]) =>
        `<tr class="property-row property-row-${type}"><th>${name}</th><td>${value}</td></tr>`
    )
    .join('') +
  '</tbody></table>';
/** An embedded database as a workspace export writes it. */
const embed = (
  block: string,
  name: string,
  href: string,
  settings: [column: string, type: string, condition: string][] = []
) =>
  `<div id="${uuid(block)}" class="collection-content" dir="ltr"><h4 class="collection-title">${name}</h4><a href="${encodeURI(href)}"><code>${name}</code></a><br/>` +
  (settings.length
    ? '<div style="font-size:0.7em"><b>Metadata: Filters &amp; Sorts</b><br/>The following filters and sorts are applied to the database<table><tbody><tr><th>Property name</th><th>Type</th><th>Condition</th></tr>' +
      settings
        .map((cells) => `<tr><td>${cells.join('</td><td>')}</td></tr>`)
        .join('') +
      '</tbody></table></div>'
    : '') +
  '</div>';

async function planned(
  t: TestContext,
  zips: Record<string, Files>[],
  check: (result: {
    summary: Awaited<ReturnType<typeof buildPlan>>;
    at: (notionId: string) => PlannedNode;
    parent: (node: PlannedNode) => PlannedNode | undefined;
    blocks: (node: PlannedNode) => Block[];
    text: (node: PlannedNode) => string;
    views: (database: PlannedNode) => (DatabaseViewAttributes & {
      id: string;
    })[];
  }) => void | Promise<void>
) {
  const root = await mkdtemp(join(tmpdir(), 'embedded-databases-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources: Awaited<ReturnType<typeof fingerprintZip>>[] = [];
  for (const [index, parts] of zips.entries()) {
    const outer = new Zip();
    for (const [name, files] of Object.entries(parts)) {
      const part = new Zip();
      for (const [path, content] of Object.entries(files))
        part.addFile(path, Buffer.from(content));
      outer.addFile(name, part.toBuffer());
    }
    const path = join(root, index + '.zip');
    await writeFile(path, outer.toBuffer());
    sources.push(await fingerprintZip(path));
  }
  const output = join(root, 'output');
  await mkdir(output);
  await withCheckpoint(output, (db) => {
    const run = async (
      archive: ReadonlyMap<string, ArchiveFile>,
      joined: boolean
    ) => {
      const summary = await buildPlan(
        db,
        archive,
        'Trial',
        undefined,
        undefined,
        false,
        undefined,
        joined ? undefined : await buildSourceUnion(archive)
      );
      const nodes = db.prepare('SELECT * FROM nodes').all() as PlannedNode[];
      const blocks = (node: PlannedNode) =>
        inOrder(
          (
            new YDoc(
              [...bodyMutations(db, node.id)].map(({ data }) => data.data)
            ).getObject() as { blocks?: Record<string, Block> }
          ).blocks ?? {},
          node.id
        );
      await check({
        summary,
        at: (notionId) => {
          const found = nodes.filter(
            (node) => attributes(node).metadata?.['notion.id'] === notionId
          );
          assert.equal(found.length, 1, 'one node for ' + notionId);
          return found[0]!;
        },
        parent: (node) => nodes.find(({ id }) => id === node.parent_id),
        blocks,
        text: (node) => JSON.stringify(blocks(node)),
        views: (database) =>
          nodes.flatMap((node) => {
            const attrs = attributes(node);
            return attrs.type === 'database_view' &&
              node.parent_id === database.id
              ? [{ ...attrs, id: node.id }]
              : [];
          }),
      });
    };
    return sources.length === 1
      ? withArchive(sources[0]!.path, output, limits, (archive) =>
          run(archive, true)
        )
      : withArchiveSet(sources, output, limits, (archive, layout) =>
          run(archive, layout.whole)
        );
  });
}
type Block = {
  id: string;
  type: string;
  index: string;
  parentId: string;
  attrs?: Record<string, unknown>;
};
/** The blocks as one reads them, each before what is inside of it. */
const inOrder = (blocks: Record<string, Block>, parentId: string): Block[] =>
  Object.values(blocks)
    .filter((block) => block.parentId === parentId)
    .sort((a, b) => (a.index < b.index ? -1 : 1))
    .flatMap((block) => [block, ...inOrder(blocks, block.id)]);
const databases = (blocks: Block[]) =>
  blocks.filter(({ type }) => type === 'database').map(({ attrs }) => attrs!);
const whole = (files: Files) => [{ [EXPORT + '-Part-1.zip']: files }];

const tasks: Files = {
  [`Home/Tasks ${TASKS}_all.csv`]:
    'Name,Owner,Count,Due,Label\nFirst,A,2,"January 2, 2026",x\nSecond,B,1,"January 1, 2026",y\n',
  [`Home/Tasks/First ${ROW}.html`]: page(
    '<p>Row text</p>',
    row([
      ['Owner', 'text', 'A'],
      ['Count', 'number', '2'],
      ['Due', 'date', '<time datetime="2026-01-02">January 2, 2026</time>'],
      ['Label', 'select', '<span class="selected-value">x</span>'],
    ])
  ),
};
const home = {
  [`Home ${HOME}.html`]: page(
    '<p>Before</p>' +
      embed(TASKS, 'Tasks', `Home/Tasks ${TASKS}_all.csv`) +
      '<p>After</p>'
  ),
};

test('an embedded database is the database at home and a view elsewhere, never a copy', async (t) => {
  await planned(
    t,
    whole({
      ...tasks,
      ...home,
      // The linked HTML file is not in the export. Only the ID is.
      [`Board ${BOARD}.html`]: page(
        '<p>Above</p><div class="column-list"><div class="column">' +
          embed(BLOCK, 'Tasks', `Elsewhere/Tasks ${TASKS}.html`, [
            ['Owner', 'Filter', ''],
            ['Count', 'Sort', 'Descending'],
            ['Name', 'Sort', 'Ascending'],
          ]) +
          '</div><div class="column"><p>Beside</p></div></div>' +
          embed(id('c'), 'Tasks', `Elsewhere/Tasks ${TASKS}.html`)
      ),
    }),
    ({ summary, at, parent, blocks, text, views }) => {
      const database = at(TASKS);
      assert.equal(summary.databases, 1);
      assert.equal(summary.records, 2);
      assert.deepEqual(summary.databaseEmbeds, {
        homes: 1,
        views: 2,
        sorted: 1,
        parents: 1,
      });
      assert.equal(summary.linkedDatabaseViews, 2);
      assert.equal(parent(database)!.id, at(HOME).id);

      assert.deepEqual(
        blocks(at(HOME)).map(({ type }) => type),
        ['paragraph', 'database', 'paragraph']
      );
      assert.deepEqual(
        blocks(at(HOME))
          .filter(({ type }) => type === 'database')
          .map(({ id, attrs }) => [id, attrs]),
        [[database.id, { inline: true }]]
      );

      const [table, sorted, ...rest] = views(database);
      assert.equal(rest.length, 0);
      assert.equal(table!.manualSort, true);
      const fields = attributes(database);
      assert(fields.type === 'database');
      const count = Object.values(fields.fields).find(
        ({ name }) => name === 'Count'
      )!;
      assert.equal(sorted!.inline, true);
      assert.equal(sorted!.manualSort, undefined);
      assert.equal(sorted!.filters, undefined);
      assert.deepEqual(
        Object.keys(sorted!.sorts!)
          .sort()
          .map((key) => {
            const { fieldId, direction } = sorted!.sorts![key]!;
            return [fieldId, direction];
          }),
        [
          [count.id, 'desc'],
          ['name', 'asc'],
        ]
      );
      const shown = databases(blocks(at(BOARD)));
      assert.deepEqual(
        shown.map(({ sourceDatabaseId, sourceViewId }) => [
          sourceDatabaseId,
          sourceViewId ?? null,
        ]),
        [
          [database.id, sorted!.id],
          [database.id, null],
        ]
      );
      assert.doesNotMatch(text(at(BOARD)), /Metadata|Property name/);
      assert.match(text(at(BOARD)), /Above.*Beside/);

      assert.deepEqual(
        planDifferences(summary)
          .filter(({ code }) => code.startsWith('linked-db-'))
          .map(({ code, source, setting }) => [code, source?.path, setting]),
        [['linked-db-filters', `Board ${BOARD}.html`, 'Tasks: Owner']]
      );
      assert.equal(
        attributes(at(BOARD)).metadata?.[IMPORT_RESERVATION],
        'linked-db-filters'
      );
    }
  );
});

test('only sorts with a known order are restored, and the others are named', async (t) => {
  await planned(
    t,
    whole({
      ...tasks,
      [`Home/Tasks ${TASKS}_all.csv`]:
        'Name,Owner,Count,Due,Label,Late,Unknown\nFirst,A,2,"January 2, 2026",x,"January 2, 2026 9:00 AM → 10:00 AM",1\n',
      [`Home/Tasks/First ${ROW}.html`]: page(
        '',
        row([
          ['Owner', 'text', 'A'],
          ['Count', 'number', '2'],
          ['Due', 'date', '<time datetime="2026-01-02">January 2, 2026</time>'],
          ['Label', 'select', '<span class="selected-value">x</span>'],
          ['Late', 'date', '<time>January 2, 2026 9:00 AM → 10:00 AM</time>'],
        ])
      ),
      [`Home ${HOME}.html`]: page(
        embed(
          TASKS,
          'Tasks',
          `Home/Tasks ${TASKS}_all.csv`,
          ['Due', 'Owner', 'Label', 'Late', 'Unknown', 'Gone'].map((name) => [
            name,
            'Sort',
            'Ascending',
          ])
        )
      ),
      [`Board ${BOARD}.html`]: page(
        embed(BLOCK, 'Tasks', `Home/Tasks ${TASKS}.html`)
      ),
    }),
    ({ summary, at, blocks, views }) => {
      const database = attributes(at(TASKS));
      assert(database.type === 'database');
      const names = (view: DatabaseViewAttributes) =>
        Object.keys(view.sorts ?? {})
          .sort()
          .map((key) => database.fields[view.sorts![key]!.fieldId]!.name);
      const [table, plain] = views(at(TASKS));
      assert.deepEqual(names(table!), ['Due', 'Owner']);
      // The other block had no sort, so it must not open on the sorted table.
      assert.deepEqual(names(plain!), []);
      assert.equal(plain!.manualSort, true);
      assert.equal(databases(blocks(at(BOARD)))[0]!.sourceViewId, plain!.id);
      assert.deepEqual(
        summary.databaseEmbedDifferences?.map(({ code, setting }) => [
          code,
          setting,
        ]),
        [['linked-db-sorts', 'Tasks: Label, Late, Unknown, Gone']]
      );
    }
  );
});

test('a link stays as exported when its database cannot be named', async (t) => {
  const settings: [string, string, string][] = [['Owner', 'Filter', '']];
  await planned(
    t,
    whole({
      ...tasks,
      [`Board ${BOARD}.html`]: page(
        embed(BLOCK, 'Absent', `Absent ${OTHER}.html`, settings) +
          embed(id('c'), 'Outside', 'https://www.notion.so/' + id('d')) +
          embed(id('e'), 'Tasks', `Home/Tasks ${TASKS}.html`).replace(
            '<br/>',
            '<p>Unexpected content</p>'
          )
      ),
    }),
    ({ summary, at, blocks, text }) => {
      assert.deepEqual(databases(blocks(at(BOARD))), []);
      assert.match(
        text(at(BOARD)),
        /Absent.*Metadata.*Owner.*Outside.*Unexpected content/
      );
      assert.equal(summary.databaseEmbeds, undefined);
      assert.deepEqual(
        summary.databaseEmbedDifferences?.map(({ code, setting }) => [
          code,
          setting,
        ]),
        [
          ['linked-db-source-missing', 'Absent'],
          ['linked-db-source-missing', 'Outside'],
          ['linked-db-embed-unread', 'Tasks'],
        ]
      );
    }
  );
});

test('nonempty conditions and unknown embed descendants keep their exported content', async (t) => {
  const base = embed(BLOCK, 'Tasks', `Home/Tasks ${TASKS}.html`, [
    ['Owner', 'Filter', ''],
  ]);
  const variants = [
    base.replace('<td></td>', '<td>SECRET-FILTER-CONDITION</td>'),
    base.replace(
      'The following filters',
      'Unknown settings sentinel The following filters'
    ),
    base.replace('</h4>', '<span>Title child sentinel</span></h4>'),
    base.replace('</code>', '<span>Link child sentinel</span></code>'),
    base.replace(
      '<td>Owner</td>',
      '<td><a href="https://example.com">Cell sentinel</a></td>'
    ),
  ];
  for (const [index, html] of variants.entries()) {
    await planned(
      t,
      whole({ ...tasks, [`Board ${BOARD}.html`]: page(html) }),
      ({ summary, at, blocks, text }) => {
        assert.deepEqual(databases(blocks(at(BOARD))), []);
        assert.equal(
          summary.databaseEmbedDifferences?.[0]?.code,
          'linked-db-embed-unread'
        );
        assert.match(
          text(at(BOARD)),
          new RegExp(
            [
              'SECRET-FILTER-CONDITION',
              'Unknown settings sentinel',
              'Title child sentinel',
              'Link child sentinel',
              'Cell sentinel',
            ][index]!
          )
        );
      }
    );
  }
});

test('an embedded home cannot move a database out of its confirmed folder', async (t) => {
  await planned(
    t,
    whole({
      [`Home ${HOME}.html`]: page('<p>Home</p>'),
      [`Home ${HOME}/Tasks ${TASKS}_all.csv`]: 'Name\nTask\n',
      [`Board ${BOARD}.html`]: page(
        embed(TASKS, 'Tasks', `Home ${HOME}/Tasks ${TASKS}.html`)
      ),
    }),
    ({ at, parent, summary }) => {
      assert.equal(parent(at(TASKS))?.id, at(HOME).id);
      assert.ok(
        summary.databaseEmbedDifferences?.some(
          (d) => d.code === 'linked-db-parent-conflict'
        )
      );
    }
  );
});

test('only the block that is the database, on one page, settles a missing parent', async (t) => {
  // A shortened folder name that belongs to no page of the export.
  const lost = `Home 0123-4567/Tasks ${TASKS}_all.csv`;
  const csv = { [lost]: 'Name\nFirst\n' };
  const own = (path = `Home ${HOME}.html`, header = '') => ({
    [path]: page(embed(TASKS, 'Tasks', lost), header),
  });
  const view = {
    [`Board ${BOARD}.html`]: page(embed(BLOCK, 'Tasks', lost)),
  };
  await planned(t, whole({ ...csv, ...own(), ...view }), (plan) => {
    assert.equal(plan.parent(plan.at(TASKS))!.id, plan.at(HOME).id);
    assert(!plan.summary.unresolvedParents.includes(lost));
    assert.equal(plan.summary.databaseEmbeds!.parents, 1);
  });
  await planned(t, whole({ ...csv, ...view }), ({ summary, at, blocks }) => {
    assert(summary.unresolvedParents.includes(lost));
    assert.equal(databases(blocks(at(BOARD))).length, 1);
  });
  // A synced block repeats the original, so no page can claim it.
  await planned(
    t,
    whole({ ...csv, ...own(), ...own(`Board ${BOARD}.html`) }),
    ({ summary, at, blocks }) => {
      assert(summary.unresolvedParents.includes(lost));
      for (const page of [HOME, BOARD])
        assert.equal(
          databases(blocks(at(page)))[0]!.sourceDatabaseId,
          at(TASKS).id
        );
    }
  );
  // The page is a row of the database it holds.
  await planned(
    t,
    whole({
      [`Tasks ${TASKS}_all.csv`]: 'Name\nFirst\n',
      [`Tasks/First ${ROW}.html`]: page(
        embed(TASKS, 'Tasks', `../Tasks ${TASKS}_all.csv`),
        row([['Owner', 'text', '']])
      ),
    }),
    ({ summary, at, parent }) => {
      assert.equal(parent(at(ROW))!.id, at(TASKS).id);
      assert.notEqual(parent(at(TASKS))!.id, at(ROW).id);
      assert.equal(summary.databaseEmbeds!.parents, 0);
    }
  );
});

test('a database whose name has a # is found, though its link is cut there', async (t) => {
  await planned(
    t,
    whole({
      [`Home ${HOME}.html`]: page(
        embed(TASKS, 'Tasks #1', `Home/Tasks #1 ${TASKS}_all.csv`)
      ),
      [`Home/Tasks #1 ${TASKS}_all.csv`]: 'Name\nFirst\n',
    }),
    ({ summary, at, blocks }) => {
      assert.equal(summary.databaseEmbedDifferences, undefined);
      assert(blocks(at(HOME)).some(({ id }) => id === at(TASKS).id));
    }
  );
});

test('a database held by a row is placed in that row, once', async (t) => {
  const lost = `First 4444-4444/Notes ${OTHER}_all.csv`;
  await planned(
    t,
    whole({
      ...tasks,
      ...home,
      ['Home/Tasks/' + lost]: 'Name\nNote\n',
      [`Home/Tasks/First ${ROW}.html`]: page(
        `<p><a href="${encodeURI(lost)}">See the notes</a></p>` +
          embed(OTHER, 'Notes', lost) +
          embed(OTHER, 'Notes', lost),
        row([['Owner', 'text', 'A']])
      ),
    }),
    ({ summary, at, parent, blocks, text }) => {
      assert.equal(attributes(at(ROW)).type, 'record');
      assert.equal(parent(at(OTHER))!.id, at(ROW).id);
      assert.deepEqual(summary.unresolvedParents, []);
      assert.match(text(at(ROW)), /See the notes/);
      // The link stays a link, the first block is the database, and the
      // repeat is a view of it.
      assert.equal(
        blocks(at(ROW)).filter(
          (block) => block.type === 'database' && block.id === at(OTHER).id
        ).length,
        1
      );
      assert.equal(
        databases(blocks(at(ROW))).filter(
          ({ sourceDatabaseId }) => sourceDatabaseId === at(OTHER).id
        ).length,
        1
      );
    }
  );
});

test('bundles and an export of single pages share the databases they show', async (t) => {
  const board = {
    [`Board ${BOARD}.html`]: page(
      embed(BLOCK, 'Tasks', `Home/Tasks ${TASKS}.html`, [
        ['Count', 'Sort', 'Ascending'],
      ])
    ),
  };
  // The page and its database are in different bundles.
  const bundles = [
    { [EXPORT + '-Part-1.zip']: { ...home, ...board } },
    { [EXPORT + '-Part-2.zip']: tasks },
  ];
  // An export of one page writes the rows into the page.
  const item = `Other/Items/Thing ${THING}.html`;
  const single = {
    [SINGLE + '-Part-1.zip']: {
      [`Other ${OTHER}.html`]: page(
        `<p>Single</p><div id="${uuid(id('f'))}"><table class="collection-content"><thead><tr><th>Name</th></tr></thead><tbody><tr id="${uuid(THING)}"><td><a href="${encodeURI(item)}">Thing</a></td></tr></tbody></table></div>`
      ),
      [`Other/Items ${ITEMS}.csv`]: 'Name\nThing\n',
      [item]: page('', row([])),
    },
  };
  const shown: unknown[] = [];
  for (const zips of [bundles, [...bundles, single]])
    await planned(t, zips, ({ summary, at, parent, blocks }) => {
      assert.deepEqual(summary.sourceConflicts ?? [], []);
      const mixed = zips.length > 2;
      assert.equal(summary.databases, mixed ? 2 : 1);
      assert.equal(summary.records, mixed ? 3 : 2);
      assert.equal(parent(at(TASKS))!.id, at(HOME).id);
      const [block] = databases(blocks(at(BOARD)));
      assert.equal(block!.sourceDatabaseId, at(TASKS).id);
      assert(block!.sourceViewId);
      shown.push(summary.databaseEmbeds);
      if (mixed) {
        // The older form keeps its own path.
        const [view] = databases(blocks(at(OTHER)));
        assert.equal(view!.sourceDatabaseId, at(ITEMS).id);
        assert.equal(summary.linkedDatabaseViews, 2);
      }
    });
  assert.deepEqual(shown[0], shown[1]);
  await planned(t, [single], ({ summary, at, blocks }) => {
    assert.equal(summary.databaseEmbeds, undefined);
    assert.equal(summary.databaseEmbedDifferences, undefined);
    assert.equal(summary.linkedDatabaseViews, 1);
    assert.equal(databases(blocks(at(OTHER))).length, 1);
  });
});
