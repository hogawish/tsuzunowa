import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { YDoc } from '@colanode/crdt';
import Zip from 'adm-zip';

import { withArchive } from './archive';
import {
  attributes,
  bodyMutations,
  clearPlan,
  meta,
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';
import { plannedHref } from './destination';
import type { RowsFile } from './notion-rows';
import {
  buildPlan,
  planDifferences,
  type DatabaseColumnTypes,
  type NotionParent,
} from './plan';
import { creation } from './transfer';
import {
  buildNotionRecordFields,
  readRelationTargets,
  planNotionFields,
  type TypedFromApi,
} from '../../packages/ui/src/lib/notion-import-fields';

const limits = { maxEntries: 100, maxExpandedBytes: 1024 ** 2 };
const page = (body: string) => '<div class="page-body">' + body + '</div>';

async function planZipRows(
  files: Record<string, string>,
  check: (
    summary: Awaited<ReturnType<typeof buildPlan>>,
    fetch: (path: string) => PlannedNode | undefined,
    body: (node: PlannedNode) => string,
    columnTypes: DatabaseColumnTypes[]
  ) => void,
  reverseEntries = false,
  notionParents?: ReadonlyMap<string, NotionParent>,
  pairRowsByTitle = false,
  notionRows?: RowsFile,
  archiveLimits = limits
) {
  const temporary = await mkdtemp(join(tmpdir(), 'tsuzunowa-notion-rows-'));
  try {
    const zip = new Zip();
    const csvPart = reverseEntries ? new Zip() : zip;
    for (const [path, text] of Object.entries(files))
      (path.endsWith('.csv') ? csvPart : zip).addFile(path, Buffer.from(text));
    const path = join(temporary, 'export.zip');
    if (reverseEntries) {
      const envelope = new Zip();
      envelope.addFile('Export-Part-1.zip', csvPart.toBuffer());
      envelope.addFile('Export-Part-2.zip', zip.toBuffer());
      envelope.writeZip(path);
    } else {
      zip.writeZip(path);
    }
    await withCheckpoint(temporary, (db) =>
      withArchive(path, temporary, archiveLimits, async (archive) => {
        const summary = await buildPlan(
          db,
          reverseEntries ? new Map([...archive].reverse()) : archive,
          'Migration',
          undefined,
          notionParents,
          pairRowsByTitle,
          notionRows
        );
        const fetch = (path: string) =>
          db.prepare('SELECT * FROM nodes WHERE path=?').get(path) as
            | PlannedNode
            | undefined;
        const body = (node: PlannedNode) =>
          JSON.stringify(
            new YDoc(
              [...bodyMutations(db, node.id)].map(({ data }) => data.data)
            ).getObject()
          );
        check(
          summary,
          fetch,
          body,
          meta<DatabaseColumnTypes[]>(db, 'database-column-types')!
        );
      })
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

test('preserves editable Mermaid source in the ZIP document update', async () => {
  await planZipRows(
    {
      'Diagrams.html': page(
        '<pre class="code"><code class="language-Mermaid">flowchart LR\n  A[開始] --&gt; B["A &amp; B"]<br>  B --&gt; C[完了]</code></pre>' +
          '<pre><code class="language-python">print("ordinary code")</code></pre>' +
          '<pre><code class="language-mermaid"></code></pre>'
      ),
    },
    (summary, fetch, body) => {
      const content = JSON.parse(body(fetch('Diagrams.html')!));
      const blocks = Object.values(content.blocks) as Array<{
        type: string;
        attrs?: { language?: string };
        content?: Array<{ type: string; text: string }>;
      }>;
      const mermaid = blocks.filter(
        (block) => block.attrs?.language === 'mermaid'
      );
      assert.equal(mermaid.length, 2);
      assert.equal(mermaid[0]!.type, 'codeBlock');
      assert.deepEqual(mermaid[0]!.content, [
        {
          type: 'text',
          text: 'flowchart LR\n  A[開始] --> B["A & B"]\n  B --> C[完了]',
        },
      ]);
      assert.match(
        JSON.stringify(
          blocks.filter((block) => block.attrs?.language !== 'mermaid')
        ),
        /ordinary code/
      );
      assert(
        summary.warnings.includes('Mermaid source was empty in Diagrams.html.')
      );
    }
  );
});

test('stores toggle headings and their nested body in planned CRDT updates for HTML and Markdown', async () => {
  await planZipRows(
    {
      'HTML.html': page(
        '<details><summary><h1>Large title</h1></summary><p>Outer body</p><details><summary><h2>Nested title</h2></summary><p>Nested body</p></details></details>'
      ),
      'Markdown.md':
        '### Small title {toggle="true"}\n\tMarkdown body\n\nAfter',
    },
    (_summary, fetch, body) => {
      for (const [path, levels, texts] of [
        [
          'HTML.html',
          [1, 2],
          ['Large title', 'Outer body', 'Nested title', 'Nested body'],
        ],
        ['Markdown.md', [3], ['Small title', 'Markdown body', 'After']],
      ] as const) {
        const blocks = Object.values(
          JSON.parse(body(fetch(path)!)).blocks
        ) as Array<{
          id: string;
          type: string;
          parentId: string;
          attrs?: { headingLevel?: number };
          content?: Array<{ text?: string }>;
        }>;
        const toggles = blocks.filter((block) => block.type === 'toggle');
        assert.deepEqual(
          toggles.map((block) => block.attrs?.headingLevel),
          levels
        );
        assert.deepEqual(
          blocks
            .filter((block) => block.content?.length)
            .map((block) => block.content![0]!.text),
          texts
        );
        for (const toggle of toggles) {
          assert.equal(
            blocks.find((block) => block.parentId === toggle.id)?.type,
            'paragraph'
          );
        }
        if (toggles.length > 1)
          assert.equal(toggles[1]!.parentId, toggles[0]!.id);
      }
    }
  );
});

test('keeps raw column types and destination bindings, including unsupported and ambiguous types', async () => {
  const row = 'Build aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.html';
  const properties = [
    [
      'multi_select',
      'Labels',
      '<span class="selected-value">A</span><span class="selected-value">B</span>',
    ],
    ['people', 'Owner', 'Fixture Person'],
    ['people', 'Mixed', 'Fixture Person'],
    ['formula', 'Mixed', 'Calculated'],
    ['relation', 'Hidden reference', 'Linked item'],
  ]
    .map(
      ([type, name, value]) =>
        `<tr class="property-row-${type}"><th>${name}</th><td>${value}</td></tr>`
    )
    .join('');
  await planZipRows(
    {
      'Tasks.csv':
        'Name,Labels,Owner,Mixed,CSV only\nBuild,"A, B",Fixture Person,Original,Plain',
      'Tasks.html': page(
        '<table class="collection-content"><tr><th>Name</th><th>Labels</th><th>Owner</th><th>Mixed</th><th>CSV only</th></tr>' +
          '<tr><td><a href="' +
          encodeURIComponent(row) +
          '">Build</a></td>' +
          '<td><span class="selected-value">A</span><span class="selected-value">B</span></td>' +
          '<td>Fixture Person</td><td>Original</td><td>Plain</td></tr></table>'
      ),
      [row]:
        '<table class="properties">' +
        properties +
        '</table>' +
        page('<p>Original row body</p>'),
    },
    (_summary, fetch, body, evidence) => {
      const database = fetch('Tasks.html')!;
      const record = fetch(row)!;
      const node = attributes(database);
      assert(node.type === 'database');
      assert.equal(record.parent_id, database.id);
      assert.match(body(record), /Original row body/);
      assert.equal(evidence.length, 1);
      assert.deepEqual(evidence[0]?.source, { path: 'Tasks.html' });
      assert.deepEqual(evidence[0]?.destination, { id: database.id });
      const field = (name: string) =>
        evidence[0]!.columns.find((column) => column.name === name)!;
      const destination = (name: string) => {
        const { id, type } = Object.values(node.fields).find(
          (item) => item.name === name
        )!;
        return { id, type };
      };
      assert.deepEqual(field('Labels').sourceTypes, [
        { type: 'multi_select', rows: 1 },
      ]);
      assert.deepEqual(field('Labels').destination, destination('Labels'));
      assert.equal(field('Labels').destination?.type, 'multi_select');
      assert.deepEqual(field('Owner').sourceTypes, [
        { type: 'people', rows: 1 },
      ]);
      assert.deepEqual(field('Owner').destination, destination('Owner'));
      assert.equal(field('Owner').destination?.type, 'text');
      assert.deepEqual(field('Mixed').sourceTypes, [
        { type: 'formula', rows: 1 },
        { type: 'people', rows: 1 },
      ]);
      assert.equal(field('Mixed').ambiguousRows, 1);
      assert.deepEqual(field('CSV only').sourceTypes, []);
      assert.deepEqual(field('Hidden reference').sourceTypes, [
        { type: 'relation', rows: 1 },
      ]);
      assert.equal(field('Hidden reference').destination, undefined);
      assert(!JSON.stringify(evidence).includes('Fixture Person'));
    }
  );
});

test('a database written inside a page keeps its rows instead of losing them', async () => {
  // Notion exports a database that lives in a page as
  // "<block> <blockId>_<name> <databaseId>.csv" and writes its row pages
  // under "<block>/<name>/". The table in the page carries the block's id,
  // not the database's, so nothing in the export reads as owning those
  // rows unless the folded name is read on both sides.
  const page_ = 'Cuts ' + '1'.repeat(32) + '.html';
  const block = '2'.repeat(32);
  const database = '3'.repeat(32);
  const ids = ['4', '5'].map((char) => char.repeat(32));
  const titles = ['Shot A', 'Shot B'];
  const folder = 'Cuts/Untitled/Shots/';
  const bodies = ids.map(
    (id, index) => folder + titles[index] + ' ' + id + '.html'
  );
  const csv = 'Cuts/Untitled ' + block + '_Shots ' + database + '.csv';
  const href = (path: string) =>
    path.split('/').map(encodeURIComponent).join('/');
  const files: Record<string, string> = {
    [csv]: 'Name,State\nShot A,Red\nShot B,Blue',
    [page_]: page(
      '<p>Notes</p>' +
        exportedTable(
          block,
          'Shots',
          ['Name', 'State'],
          ids.map((id, index) => ({
            id,
            cells: [
              '<a href="' +
                href(bodies[index]!) +
                '">' +
                titles[index] +
                '</a>',
              index ? 'Blue' : 'Red',
            ],
          }))
        )
    ),
  };
  for (const [index, path] of bodies.entries())
    files[path] = page('<p>Body ' + index + '</p>');
  await planZipRows(files, (summary, fetch, body) => {
    const owner = fetch(csv);
    assert(owner, 'the CSV should have become a database');
    assert.equal(attributes(owner).type, 'database');
    for (const [index, path] of bodies.entries()) {
      const node = fetch(path);
      assert(node, path);
      const attrs = attributes(node);
      assert.equal(
        attrs.type,
        'record',
        path + ' should be a row of its database'
      );
      assert.equal(
        attrs.parentId,
        owner.id,
        path + ' belongs to the database in the page'
      );
      assert.match(body(node), new RegExp('Body ' + index));
    }
    // One database, its own two rows, and a view of it left in the page:
    // nothing is copied and nothing is left loose.
    assert.equal(summary.databases, 1);
    assert.equal(summary.records, 2);
    assert.equal(summary.linkedDatabaseViews, 1);
    assert.deepEqual(summary.unresolvedParents, []);
    assert.match(body(fetch(page_)!), new RegExp(owner.id));
  });
});

test('folded inline CSV and its HTML companion share one canonical database', async () => {
  const block = '2'.repeat(32);
  const database = '3'.repeat(32);
  const rowId = '4'.repeat(32);
  const stem = 'Cuts/Untitled ' + block + '_Shots ' + database;
  const companion = stem + '.html';
  const row = 'Cuts/Untitled/Shots/Shot A ' + rowId + '.html';
  const pagePath = 'Cuts ' + '1'.repeat(32) + '.html';
  const href = row.split('/').map(encodeURIComponent).join('/');
  for (const csv of [stem + '.csv', stem + '_all.csv']) {
    const files = {
      [csv]: 'Name,State\nShot A,Red',
      [companion]: page('<p>Database notes</p>'),
      [pagePath]: page(
        '<p>Notes</p>' +
          exportedTable(
            block,
            'Shots',
            ['Name', 'State'],
            [{ id: rowId, cells: ['<a href="' + href + '">Shot A</a>', 'Red'] }]
          )
      ),
      [row]: page('<p>Original row body</p>'),
    };
    for (const reverse of [false, true]) {
      await planZipRows(
        files,
        (summary, fetch, body) => {
          const owner = fetch(companion)!;
          const record = fetch(row)!;
          assert.equal(attributes(owner).type, 'database');
          assert.equal(summary.databases, 1);
          assert.equal(summary.records, 1);
          assert.equal(attributes(record).type, 'record');
          assert.equal(record.parent_id, owner.id);
          assert.match(body(record), /Original row body/);
          assert.equal(summary.linkedDatabaseViews, 1);
          assert.match(body(fetch(pagePath)!), new RegExp(owner.id));
        },
        reverse
      );
    }
  }
});

test('a competing folded and ordinary DB folder needs independent ownership evidence', async () => {
  const foldedId = '3'.repeat(32);
  const ordinaryId = '5'.repeat(32);
  const rowId = '4'.repeat(32);
  const folded =
    'Cuts/Untitled ' + '2'.repeat(32) + '_Shots ' + foldedId + '.csv';
  const ordinary = 'Cuts/Untitled/Shots ' + ordinaryId + '.csv';
  const row = 'Cuts/Untitled/Shots/Shot A ' + rowId + '.html';
  const href = row.split('/').map(encodeURIComponent).join('/');
  for (const ownerId of ['6'.repeat(32), ordinaryId, foldedId]) {
    const files = {
      [folded]: 'Name,State\nShot A,Red',
      [ordinary]: 'Name,State\nShot A,Red',
      'Board.html': page(
        '<p>Board</p>' +
          exportedTable(
            ownerId,
            'Shots',
            ['Name', 'State'],
            [{ id: rowId, cells: ['<a href="' + href + '">Shot A</a>', 'Red'] }]
          )
      ),
      [row]: page('<p>Original row body</p>'),
    };
    for (const reverse of [false, true]) {
      await planZipRows(
        files,
        (summary, fetch, body) => {
          const record = fetch(row)!;
          const foldedNode = fetch(folded)!;
          const ordinaryNode = fetch(ordinary)!;
          const board = body(fetch('Board.html')!);
          // No duplicate DB or lost document, regardless of archive order.
          assert.equal(summary.databases, 2);
          assert.match(body(record), /Original row body/);
          if (ownerId !== ordinaryId && ownerId !== foldedId) {
            assert.equal(attributes(record).type, 'page');
            assert.equal(summary.linkedDatabaseViews, 0);
            assert(!board.includes(foldedNode.id));
            assert(!board.includes(ordinaryNode.id));
            return;
          }
          const correct = ownerId === ordinaryId ? ordinaryNode : foldedNode;
          const other = ownerId === ordinaryId ? foldedNode : ordinaryNode;
          assert.equal(attributes(record).type, 'record');
          assert.equal(record.parent_id, correct.id);
          assert.equal(summary.linkedDatabaseViews, 1);
          assert(board.includes(correct.id));
          assert(!board.includes(other.id));
        },
        reverse
      );
    }
  }
});

test('an ID-less CSV exact folder cannot bypass a competing folded alias', async () => {
  const foldedId = '3'.repeat(32);
  const rowId = '4'.repeat(32);
  const folded =
    'Cuts/Untitled ' + '2'.repeat(32) + '_Shots ' + foldedId + '.csv';
  const direct = 'Cuts/Untitled/Shots.csv';
  const row = 'Cuts/Untitled/Shots/Shot A ' + rowId + '.html';
  const href = row.split('/').map(encodeURIComponent).join('/');
  for (const ownerId of ['6'.repeat(32), foldedId]) {
    const files = {
      [folded]: 'Name,State\nShot A,Red',
      [direct]: 'Name,State\nShot A,Red',
      'Board.html': page(
        '<p>Board</p>' +
          exportedTable(
            ownerId,
            'Shots',
            ['Name', 'State'],
            [{ id: rowId, cells: ['<a href="' + href + '">Shot A</a>', 'Red'] }]
          )
      ),
      [row]: page('<p>Original row body</p>'),
    };
    for (const reverse of [false, true]) {
      await planZipRows(
        files,
        (summary, fetch, body) => {
          const record = fetch(row)!;
          const foldedNode = fetch(folded)!;
          const directNode = fetch(direct)!;
          const board = body(fetch('Board.html')!);
          assert.equal(summary.databases, 2);
          assert.match(body(record), /Original row body/);
          assert(!board.includes(directNode.id));
          if (ownerId === foldedId) {
            assert.equal(attributes(record).type, 'record');
            assert.equal(record.parent_id, foldedNode.id);
            assert.equal(summary.linkedDatabaseViews, 1);
            assert(board.includes(foldedNode.id));
          } else {
            assert.equal(attributes(record).type, 'page');
            assert.equal(summary.linkedDatabaseViews, 0);
            assert(!board.includes(foldedNode.id));
          }
        },
        reverse
      );
    }
  }
});

test('a second plan on one checkpoint replaces the first, once it is cleared', async () => {
  // What Notion has to answer for is only known once a plan has been
  // drawn, and the answers move things, so the plan is drawn again on the
  // same checkpoint. Every node is given a new identity each time, so the
  // first plan's nodes have to go first.
  const databaseId = 'a'.repeat(32);
  const csv = 'Tasks ' + databaseId + '_all.csv';
  const ids = ['b', 'c'].map((char) => char.repeat(32));
  const paths = ids.map((id) => 'Twin ' + id + '.html');
  const files: Record<string, string> = {
    [csv]: 'Name,State\nTwin,Red\nTwin,Blue',
  };
  for (const [index, path] of paths.entries())
    // The page words the value its own way, so only Notion can tell them apart.
    files[path] =
      '<table class="properties"><tr class="property-row-person"><th>State</th><td>' +
      (index ? 'Person B' : 'Person A') +
      '</td></tr></table>' +
      page('<p>Unique body ' + index + '</p>');
  const answered: RowsFile = {
    format: 1,
    fetchedAt: '2026-12-14T00:00:00.000Z',
    missing: [],
    databases: {
      [databaseId]: {
        fields: { Name: { type: 'title' }, State: { type: 'select' } },
        marked: true,
        rows: ids.map((id, index) => ({
          id,
          title: 'Twin',
          values: { Name: 'Twin', State: index ? 'Blue' : 'Red' },
        })),
      },
    },
  };
  const parents = new Map<string, NotionParent>(
    ids.map((id) => [id, { parent: databaseId, kind: 'database' as const }])
  );
  const temporary = await mkdtemp(join(tmpdir(), 'tsuzunowa-notion-again-'));
  try {
    const zip = new Zip();
    for (const [path, text] of Object.entries(files))
      zip.addFile(path, Buffer.from(text));
    const path = join(temporary, 'export.zip');
    zip.writeZip(path);
    await withCheckpoint(temporary, (db) =>
      withArchive(path, temporary, limits, async (archive) => {
        const draw = (rows?: RowsFile) =>
          buildPlan(db, archive, 'Migration', undefined, parents, false, rows);
        const fetch = (path: string) =>
          db.prepare('SELECT * FROM nodes WHERE path=?').get(path) as
            | PlannedNode
            | undefined;
        const count = () =>
          (
            db.prepare('SELECT COUNT(*) AS n FROM nodes').get() as {
              n: number;
            }
          ).n;

        // Nothing says which row either body belongs to, so both are added
        // as rows of their own.
        const first = await draw();
        const before = count();
        const firstIds = paths.map((path) => fetch(path)!.id);
        for (const path of paths)
          assert.equal(attributes(fetch(path)!).type, 'record', path);
        assert.equal(first.addedRowPages!.length, 2);
        assert.equal(first.notionBoundRows, 0);

        // Drawing again over the first plan cannot work: a path belongs to
        // one node, and the second plan's nodes are not the first's.
        await assert.rejects(() => draw(answered));

        clearPlan(db);
        assert.equal(count(), 0);
        assert.equal(meta(db, 'summary'), undefined);
        assert.equal(meta(db, 'database-column-types'), undefined);
        const second = await draw(answered);
        assert.equal(second.notionBoundRows, 2);
        // The bodies are on the rows of the table now, so the rows the first
        // plan added for them are gone rather than left behind.
        assert(count() < before, `${count()} < ${before}`);
        const survivor = db
          .prepare('SELECT id FROM nodes WHERE id IN (?, ?)')
          .get(...firstIds);
        assert.equal(survivor, undefined);
        for (const [index, path] of paths.entries()) {
          const node = fetch(path)!;
          assert.equal(attributes(node).type, 'record', path);
          assert.notEqual(node.id, firstIds[index]);
          const written = JSON.stringify(
            new YDoc(
              [...bodyMutations(db, node.id)].map(({ data }) => data.data)
            ).getObject()
          );
          assert.match(written, new RegExp('Unique body ' + index));
        }
        const after = count();
        db.prepare('UPDATE nodes SET created=1 WHERE id=?').run(second.rootId);
        assert.throws(() => clearPlan(db), /existing migration writes/);
        assert.equal(count(), after);
      })
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('harvested row IDs place every body and keep ZIP and API column types distinct', async () => {
  const databaseId = 'a'.repeat(32);
  const path = 'Tasks ' + databaseId + '_all.csv';
  const ids = ['b', 'c', 'd', 'e'].map((char) => char.repeat(32));
  const paths = ids.map(
    (id, index) => (index < 2 ? 'Twin ' : 'Same ') + id + '.html'
  );
  const fetchedAt = '2026-12-14T00:00:00.000Z';
  const parents = new Map<string, NotionParent>(
    ids.map((id) => [id, { parent: databaseId, kind: 'database' }])
  );
  const files: Record<string, string> = {
    [path]: 'Name,State\nTwin,Red\nTwin,Blue\nSame,Red\nSame,Red',
  };
  for (const [index, body] of paths.entries()) {
    const state = index === 1 ? 'Blue' : 'Red';
    files[body] =
      '<table class="properties"><tr class="property-row-status"><th>State</th><td>' +
      '<span class="selected-value">' +
      state +
      '</span></td></tr></table>' +
      page('<p>Unique body ' + index + '</p>');
  }
  await planZipRows(
    files,
    (summary, fetch, body, report) => {
      const database = fetch(path)!;
      // The last two rows read the same in every column, so it makes no
      // difference which body joins which of them. The first two differ in
      // a value the pages show.
      assert.equal(summary.valuePairedRows, 4);
      assert.equal(summary.notionBoundRows, 0);
      assert.equal(summary.titlePairedRows, 0);
      assert.deepEqual(summary.rowBodyDifferences, []);
      for (const [index, path] of paths.entries()) {
        const node = fetch(path)!;
        const attrs = attributes(node);
        assert.match(body(node), new RegExp('Unique body ' + index));
        assert(attrs.type === 'record');
        assert.equal(attrs.parentId, database.id);
        const db = attributes(database);
        assert(db.type === 'database');
        const state = Object.values(db.fields).find(
          ({ name }) => name === 'State'
        )!;
        assert(state.type === 'select');
        const selected = attrs.fields[state.id];
        assert(selected?.type === 'string');
        assert.equal(
          state.options?.[selected.value]?.name,
          index === 1 ? 'Blue' : 'Red'
        );
      }
      const columns = report[0]!.columns;
      assert.deepEqual(report[0]!.notionApi, { databaseId, fetchedAt });
      const state = columns.find(({ name }) => name === 'State')!;
      assert.deepEqual(state.sourceTypes, [{ type: 'status', rows: 4 }]);
      assert.deepEqual(state.apiTypes, [
        { name: 'State', type: 'select', options: ['Red', 'Blue', 'Green'] },
      ]);
      assert.equal(state.destination?.type, 'select');
      const hidden = columns.find(({ name }) => name === 'Hidden')!;
      assert.deepEqual(hidden.apiTypes, [{ name: 'Hidden', type: 'people' }]);
      assert.deepEqual(hidden.sourceTypes, []);
      assert.equal(hidden.destination, undefined);
    },
    true,
    parents,
    true,
    {
      format: 1,
      fetchedAt,
      missing: [],
      databases: {
        [databaseId]: {
          fields: {
            Name: { type: 'title' },
            State: { type: 'select', options: ['Red', 'Blue', 'Green'] },
            Hidden: { type: 'people' },
          },
          rows: ids.map((id, index) => {
            const title = index < 2 ? 'Twin' : 'Same';
            return {
              id,
              title,
              values: { Name: title, State: index === 1 ? 'Blue' : 'Red' },
            };
          }),
        },
      },
    }
  );
});

test('a repeated title is settled by the columns the table also shows', async () => {
  const open = 'Review aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.html';
  const done = 'Review bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.html';
  await planZipRows(
    {
      'Tasks.csv': 'Name,Status\nReview,Open\nReview,Done',
      'Tasks.html': page(
        '<table class="collection-content"><tr><th>Name</th><th>Status</th></tr>' +
          '<tr><td><a href="Review%20aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.html">Review</a></td><td>Open</td></tr>' +
          '<tr><td><a href="Review%20bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.html">Review</a></td><td>Done</td></tr></table>'
      ),
      [open]: page('<p>Still being reviewed</p>'),
      [done]: page('<p>Review finished</p>'),
    },
    (summary, fetch, body) => {
      // Both rows are called Review. The status each body sits beside in the
      // exported table says which row it is, so neither is left as a page.
      assert.equal(summary.rowBodyDifferences.length, 0);
      for (const [path, status, text] of [
        [open, 'Open', 'Still being reviewed'],
        [done, 'Done', 'Review finished'],
      ] as const) {
        const node = fetch(path)!;
        const record = attributes(node);
        assert(record.type === 'record', path);
        assert.equal(node.parent_id, fetch('Tasks.html')!.id);
        assert(
          Object.values(record.fields).some((field) => field.value === status),
          path
        );
        assert(body(node).includes(text));
      }
    }
  );
});

test('pairs a flat CSV row through its database HTML and retains title-only pages', async () => {
  const entry = 'Install aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.html';
  const other = 'Install cccccccccccccccccccccccccccccccc.html';
  await planZipRows(
    {
      'Tasks.csv':
        'Name,Status\nInstall,Open\nGuide,Done\nReference,Open\nMissing,Open',
      'Tasks.html': page(
        '<table class="collection-content"><tr><th>Name</th><th>Status</th></tr>' +
          '<tr><td><a href="Install%20aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.html">Install</a></td><td>Open</td></tr>' +
          '<tr><td>Reference</td><td><a href="Reference.html">Open</a></td></tr></table>'
      ),
      [entry]: page('<p>Installation notes</p>'),
      [other]: page('<p>Another database’s installation notes</p>'),
      'Other.csv': 'Name\nInstall',
      'Other.html': page(
        '<table class="collection-content"><tr><th>Name</th></tr>' +
          '<tr><td><a href="Install%20cccccccccccccccccccccccccccccccc.html">Install</a></td></tr></table>'
      ),
      'Guide.html': page('<p>Ordinary page content</p>'),
      'Reference.html': page('<p>A link from a different column</p>'),
      'Index.html': page(
        '<p>See <a href="Install%20aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.html">Install</a>.</p>'
      ),
    },
    (summary, fetch, body) => {
      const install = fetch(entry)!;
      const guide = fetch('Guide.html')!;
      assert.equal(install.parent_id, fetch('Tasks.html')!.id);
      const record = attributes(install);
      assert(record.type === 'record');
      assert(
        Object.values(record.fields).some((field) => field.value === 'Open')
      );
      assert(body(install).includes('Installation notes'));
      assert.equal(attributes(fetch(other)!).type, 'record');
      assert.equal(fetch(other)!.parent_id, fetch('Other.html')!.id);
      assert(body(fetch('Index.html')!).includes(plannedHref(install.id)));
      assert.equal(attributes(guide).type, 'page');
      assert(body(guide).includes('Ordinary page content'));
      assert.equal(attributes(fetch('Reference.html')!).type, 'page');
      assert.equal(fetch('Tasks.html#row-0'), undefined);
      assert.equal(attributes(fetch('Tasks.html#row-1')!).type, 'record');
      assert.equal(attributes(fetch('Tasks.html#row-2')!).type, 'record');
      assert.equal(attributes(fetch('Tasks.html#row-3')!).type, 'record');
      const view = attributes(fetch('Tasks.html#table-view')!);
      assert(view.type === 'database_view');
      assert.deepEqual(view.manualRowOrder, [
        install.id,
        fetch('Tasks.html#row-1')!.id,
        fetch('Tasks.html#row-2')!.id,
        fetch('Tasks.html#row-3')!.id,
      ]);
      assert.equal(summary.records, 5);
      assert(
        summary.warnings.some((warning) => warning.includes('3 CSV rows'))
      );
    }
  );
});

test('restores a flat ZIP page tree and leaves ambiguous or circular links as references', async () => {
  const id = (digit: string) => digit.repeat(32);
  const file = (name: string, digit: string) => `${name} ${id(digit)}.html`;
  const link = (name: string, digit: string, blockDigit = digit) =>
    `<figure class="link-to-page" id="${id(blockDigit)}"><a href="${encodeURIComponent(file(name, digit))}">${name}</a></figure>`;
  await planZipRows(
    {
      'Home.html': page(link('Team', '1') + link('Unclear', '4')),
      [file('Team', '1')]: page(
        link('Guide', '2') + link('Reference', '3', '8')
      ),
      [file('Guide', '2')]: page('<p>Guide body</p>'),
      [file('Reference', '3')]: page(link('Unclear', '4')),
      [file('Unclear', '4')]: page('<p>Conflicting parents</p>'),
      [file('Loop A', '5')]: page(link('Loop B', '6')),
      [file('Loop B', '6')]: page(link('Loop A', '5')),
    },
    (summary, fetch, body) => {
      const home = fetch('Home.html')!;
      const team = fetch(file('Team', '1'))!;
      const guide = fetch(file('Guide', '2'))!;
      const reference = fetch(file('Reference', '3'))!;
      const unresolved = fetch('#unresolved-parents')!;
      assert.equal(unresolved.parent_id, summary.rootId);
      assert.equal(home.parent_id, unresolved.id);
      assert.equal(team.parent_id, home.id);
      assert.equal(guide.parent_id, team.id);
      assert.equal(reference.parent_id, unresolved.id);
      assert(body(team).includes(plannedHref(reference.id)));
      for (const [name, digit] of [
        ['Unclear', '4'],
        ['Loop A', '5'],
        ['Loop B', '6'],
      ] as const)
        assert.equal(fetch(file(name, digit))!.parent_id, unresolved.id);
      assert(
        summary.warnings.some((warning) =>
          warning.includes('conflicting parent')
        )
      );
      assert(
        summary.warnings.some((warning) => warning.includes('Circular Notion'))
      );
      assert(
        summary.warnings.some((warning) =>
          warning.includes('Notion — Parent unresolved" (5 total)')
        )
      );
    }
  );
});

test('treats a link to another branch of the archive as a reference', async () => {
  const id = (digit: string) => digit.repeat(32);
  const file = (name: string, digit: string) => `${name} ${id(digit)}.html`;
  const link = (from: string, name: string, digit: string) =>
    `<figure class=\"link-to-page\" id=\"${id(digit)}\"><a href=\"${encodeURIComponent(
      from + file(name, digit)
    )}\">${name}</a></figure>`;
  await planZipRows(
    {
      // Two sibling sections. The meeting note links to a page that lives
      // under the other section, the way a Notion reference block does.
      [`Meetings/${file('Review', '1')}`]: page(
        link('../Scenes/', 'Scene', '2')
      ),
      [`Scenes/${file('Scene', '2')}`]: page('<p>Scene body</p>'),
      // A real sub-page is written below the folder of the page above it.
      [`Meetings/${file('Agenda', '3')}`]: page(link('Agenda/', 'Topic', '4')),
      [`Meetings/Agenda/${file('Topic', '4')}`]: page('<p>Topic body</p>'),
    },
    (summary, fetch) => {
      const scene = fetch(`Scenes/${file('Scene', '2')}`)!;
      const agenda = fetch(`Meetings/${file('Agenda', '3')}`)!;
      const topic = fetch(`Meetings/Agenda/${file('Topic', '4')}`)!;
      // The cross-branch link must not adopt the page it points at.
      assert.equal(scene.parent_id, fetch('#unresolved-parents')!.id);
      assert(summary.unresolvedParents.includes(scene.path));
      // A link below the page's own folder still restores the parent.
      assert.equal(topic.parent_id, agenda.id);
    }
  );
});

test('files of a file property are attached to the text of their row', async () => {
  const id = (digit: string) => digit.repeat(32);
  const tasks = csvFile('Tasks', id('a'));
  const paint = 'Tasks/' + rowFile('Paint', id('1'));
  await planZipRows(
    {
      [tasks]:
        'Name,Files,Note\n' +
        'Paint,"Tasks/Paint/plan%20a.png, Tasks/Paint/list.txt",see x/y.png\n' +
        'Gone,"Tasks/Gone/old.txt, https://example.com/a.png",Tasks/none.txt',
      [paint]:
        propertyRows([
          [
            'file',
            'Files',
            '<span><a href="Paint/plan%20a.png"><img src="Paint/plan%20a.png"/></a></span>' +
              '<span><a href="Paint/list.txt">list.txt</a></span>' +
              '<span><a href="Paint/empty.txt">empty.txt</a></span>',
          ],
          ['text', 'Note', 'see x/y.png'],
        ]) + page('<p>text</p><p><a href="Paint/list.txt">list.txt</a></p>'),
      'Tasks/Paint/plan a.png': 'image',
      'Tasks/Paint/list.txt': 'list',
      'Tasks/Paint/empty.txt': '',
      'Tasks/Gone/old.txt': 'old',
    },
    (summary, fetch, body) => {
      // The text shows the list already, so only the image is added.
      const row = fetch(paint)!;
      assert.equal(attributes(row).type, 'record');
      assert.deepEqual(blockTexts(body(row)).slice(-1), ['Files']);
      assert.equal(summary.attachments, 3);
      assert.equal(summary.rowPropertyFiles, 2);
      // The hidden row has no page. Its file is known from the CSV alone.
      const gone = fetch(tasks + '#row-1')!;
      assert.deepEqual(blockTexts(body(gone)), ['Files']);
      // The names stay where they were, and no file field is made.
      const database = attributes(fetch(tasks)!);
      assert(database.type === 'database');
      assert(
        Object.values(database.fields).every(({ type }) => type === 'text')
      );
      assert(JSON.stringify(attributes(row)).includes('list.txt'));
    }
  );
});

test('names the rows whose page is not in the export, by database', async () => {
  const id = (digit: string) => digit.repeat(32);
  const tasks = csvFile('Tasks', id('a'));
  const parts = csvFile('Parts', id('b'));
  await planZipRows(
    {
      [tasks]:
        'Name,Status\nHere,Open\nGone,Done\n,Open\nTwice,Open\nTwice,Open',
      ['Tasks/' + rowFile('Here', id('1'))]: page('<p>text</p>'),
      // One of two equal rows. It is in the export, and which row is unknown.
      ['Tasks/' + rowFile('Twice', id('2'))]: page('<p>text</p>'),
      // Two rows without a title. Either may be the one page there is.
      [parts]: 'Name,Size\nBrush,1\n,2\n,3',
      ['Parts/' + rowFile('Untitled', id('4'))]: page('<p>text</p>'),
      ['Parts/' + rowFile('Brush', id('3'))]: page('<p>text</p>'),
    },
    (summary) => {
      assert.deepEqual(summary.rowsWithoutBody, [
        { path: tasks, name: 'Tasks', rows: ['Gone', 'Untitled (row 3)'] },
      ]);
      const listed = planDifferences(summary).filter(
        ({ code }) => code === 'row-body-not-exported'
      );
      assert.equal(listed.length, 1);
      assert.equal(listed[0]!.setting, 'Tasks');
      assert.deepEqual(listed[0]!.rows, ['Gone', 'Untitled (row 3)']);
    }
  );
});

test('puts the templates of a database under one templates page', async () => {
  const id = (digit: string) => digit.repeat(32);
  const home = rowFile('Home', id('9'));
  const tasks = csvFile('Home/Tasks', id('a'));
  const parts = csvFile('Home/Parts', id('b'));
  const open = csvFile('Home/Open', id('c'));
  // A page the export has under the same name.
  const own = 'Home/' + rowFile('templates', id('8'));
  const row = (title: string) =>
    propertyRows([['text', 'State', 'New']]).replace(
      '>Row<',
      '>' + title + '<'
    ) + page('<p>text of ' + title + '</p>');
  const at = (database: string, name: string, digit: string) =>
    `Home/${database}/${rowFile(name, id(digit))}`;
  const forms = [at('Tasks', 'Task form', '1'), at('Parts', 'Part form', '2')];
  const sub = `Home/Tasks/Task form/${rowFile('Steps', id('7'))}`;
  const unsure = at('Open', 'Open form', '3');
  const rows = { a: '4', b: '5', c: '6' };
  await planZipRows(
    {
      [home]: page('<p>home</p>'),
      [own]: page('<p>own</p>'),
      [tasks]: 'Name,State\nOne,New',
      [parts]: 'Name,State\nOne,New',
      // No page of the export is the second row, so the form might be.
      [open]: 'Name,State\nOne,New\nTwo,New',
      [forms[0]!]: row('Task form'),
      [sub]: page('<p>steps</p>'),
      [forms[1]!]: row('Part form'),
      [unsure]: row('Open form'),
      [at('Tasks', 'One', '4')]: row('One'),
      [at('Parts', 'One', '5')]: row('One'),
      [at('Open', 'One', '6')]: row('One'),
    },
    (summary, fetch, body) => {
      const tops = forms.map((path) => {
        const form = fetch(path)!;
        const digit = path === forms[0] ? 'a' : 'b';
        const database = fetch(path === forms[0] ? tasks : parts)!;
        assert.equal(attributes(form).type, 'page');
        assert.match(body(form), /text of/);
        // The values it presets are kept as a table.
        assert.match(body(form), /State/);
        const { metadata } = attributes(form);
        assert.equal(metadata?.['notion.template.database'], id(digit));
        assert.equal(metadata?.['import.template.database'], database.id);
        assert(
          summary.templates!.some(
            (template) =>
              template.id === form.id &&
              template.databaseId === database.id &&
              template.notionDatabaseId === id(digit)
          )
        );
        const named = fetch(
          '#templates/' + (path === forms[0] ? tasks : parts) + '#'
        )!;
        assert.equal(form.parent_id, named.id);
        assert.equal(attributes(named).metadata, undefined);
        return named.parent_id;
      });
      const top = fetch('#templates-of/' + home + '#')!;
      assert.deepEqual(tops, [top.id, top.id]);
      assert.equal(top.parent_id, fetch(home)!.id);
      assert.notEqual(top.id, fetch(own)!.id);
      assert.equal(fetch(sub)!.parent_id, fetch(forms[0]!)!.id);
      assert.equal(summary.templates!.length, 2);
      assert.equal(
        fetch(unsure)!.parent_id,
        fetch('#pages-without-row/' + open + '#')!.id
      );
      assert.deepEqual(
        summary.looseRowPages!.map(({ reason }) => reason).sort(),
        ['likely-template', 'template', 'template']
      );
    },
    false,
    new Map(
      [
        ['1', 'a'],
        ['4', 'a'],
        ['2', 'b'],
        ['5', 'b'],
        ['3', 'c'],
        ['6', 'c'],
      ].map(([child, parent]) => [
        id(child!),
        { parent: id(parent!), kind: 'database' as const },
      ])
    ),
    false,
    {
      format: 1,
      fetchedAt: '2026-01-01T00:00:00.000Z',
      missing: [],
      databases: Object.fromEntries(
        Object.entries(rows).map(([database, child]) => [
          id(database),
          { fields: {}, rows: [{ id: id(child), title: 'One', values: {} }] },
        ])
      ),
    }
  );
});

test('a link to the page of a row does not make it a page of its own', async () => {
  const tasks = csvFile('Tasks', 'a'.repeat(32));
  const body = 'Tasks/' + rowFile('Row', 'b'.repeat(32));
  const other = rowFile('Other', 'c'.repeat(32));
  await planZipRows(
    {
      [other]: page(childBlock(body, 'b')),
      [tasks]: 'Name,State\nRow,Open',
      [body]: propertyRows([['text', 'State', 'Open']]) + page('<p>text</p>'),
    },
    (summary, fetch) => {
      assert.equal(attributes(fetch(body)!).type, 'record');
      assert.equal(fetch(body)!.parent_id, fetch(tasks)!.id);
      assert.deepEqual(summary.looseRowPages, []);
    }
  );
});

test('keeps pages without a row on a page beside their database', async () => {
  const id = (digit: string) => digit.repeat(32);
  const tasks = csvFile('Home/Tasks', id('a'));
  const home = rowFile('Home', id('9'));
  const row = (title: string, state: string, note: string) =>
    propertyRows([
      ['text', 'State', state],
      ['text', 'Note', note],
    ]).replace('>Row<', '>' + title + '<') + page('<p>text</p>');
  const inTasks = (name: string, digit: string) =>
    'Home/Tasks/' + rowFile(name, id(digit));
  await planZipRows(
    {
      [home]: page('<p>home</p>'),
      // The last row holds no value at all.
      [tasks]:
        'Name,State,Note\r\nTwin,Open,https://example.com/1\r\nTwin,Open,https://example.com/2\r\nDone,Shut,\r\n,,\r\n',
      [inTasks('Twin', '1')]: row('Twin', 'Open', 'a link'),
      [inTasks('Done', '2')]: row('Done', 'Shut', ''),
      [inTasks('Untitled', '3')]: row('', '', ''),
      [inTasks('Unknown', '4')]: row('Unknown', 'Shut', ''),
      // The export shows no values here, and every fitting row has its page.
      [inTasks('Bare', '6')]: page('<p>text</p>'),
      ['Elsewhere/' + rowFile('Lone', id('5'))]: row('Lone', 'Open', ''),
    },
    (summary, fetch, body) => {
      assert.equal(attributes(fetch(inTasks('Untitled', '3'))!).type, 'record');
      assert.deepEqual(summary.looseRowPages, [
        {
          path: 'Elsewhere/' + rowFile('Lone', id('5')),
          reason: 'no-table',
        },
        {
          path: inTasks('Bare', '6'),
          databasePath: tasks,
          reason: 'no-values',
        },
        {
          path: inTasks('Unknown', '4'),
          databasePath: tasks,
          reason: 'no-row',
          notAdded: 'fits-no-row',
        },
      ]);
      assert.equal(summary.rowsWithoutPage, 2);
      const holder = fetch('#pages-without-row/' + tasks + '#')!;
      assert.equal(holder.parent_id, fetch(home)!.id);
      assert.equal(attributes(holder).type, 'page');
      assert.match(body(holder), /どの行のものか/);
      // It is not the database, so it does not carry its ID.
      assert.equal(attributes(holder).metadata, undefined);
      for (const [name, digit] of [
        ['Unknown', '4'],
        ['Bare', '6'],
      ] as const)
        assert.equal(fetch(inTasks(name, digit))!.parent_id, holder.id);
      assert.equal(
        planDifferences(summary).filter(
          ({ code }) => code === 'row-page-kept-as-page'
        ).length,
        3
      );
    }
  );
});

test('adds the text of a row that is not known as a marked row', async () => {
  const id = (digit: string) => digit.repeat(32);
  const tasks = csvFile('Home/Tasks', id('a'));
  const home = rowFile('Home', id('9'));
  const mark = '移行時に重複の可能性あり';
  const row = (title: string, state: string, note: string, text = '') =>
    propertyRows([
      ['text', 'State', state],
      ['text', 'Note', note],
    ]).replace('>Row<', '>' + title + '<') + page(text);
  const inTasks = (name: string, digit: string) =>
    'Home/Tasks/' + rowFile(name, id(digit));
  const twin = inTasks('Twin', '1');
  const reworded = inTasks('Shot 12', '2');
  const form = inTasks('Form', '4');
  const bare = inTasks('Twin', '5');
  const sub = 'Home/Tasks/Shot 12/' + rowFile('Steps', id('6'));
  await planZipRows(
    {
      [home]: page(
        `<p><a href="${encodeURI(twin.slice('Home/'.length))}">Twin</a></p>`
      ),
      // Two pages fit the second row, because a web address in a cell is not
      // told from another one. The third has another title on its page, and
      // one value is too little to join it by.
      [tasks]: `Name,State,Note,${mark}\nTwin,Open,https://example.com/1,kept\nTwin,Open,https://example.com/2,\nhttps://example.com/12,Shut,,\nDone,Shut,,`,
      [twin]: row('Twin', 'Open', 'a link', '<p>text of a twin</p>'),
      [sub]: page('<p>steps</p>'),
      [reworded]: row('Shot 12', 'Shut', '', '<p>text of a shot</p>'),
      [inTasks('Done', '3')]: row('Done', 'Shut', '', '<p>done</p>'),
      // Its values are those of no row that is left.
      [form]: row('Form', 'New', '', '<p>fill in</p>'),
      // It has nothing that its row does not have.
      [bare]: row('Twin', 'Open', 'another link'),
    },
    (summary, fetch, body) => {
      const database = fetch(tasks)!;
      const table = attributes(database);
      assert(table.type === 'database');
      const { fields } = table;
      const marks = Object.values(fields).filter(({ name }) =>
        name.startsWith(mark)
      );
      const recordAt = (path: string) => {
        const record = attributes(fetch(path)!);
        assert(record.type === 'record');
        return record;
      };
      // The column of that name in the export is left as it is.
      assert.deepEqual(
        marks.map(({ name, type }) => [name, type]),
        [
          [mark, 'text'],
          [mark + ' (2)', 'boolean'],
        ]
      );
      const added = [twin, reworded].map((path) => fetch(path)!);
      for (const [index, record] of added.entries()) {
        const { fields, metadata } = recordAt(record.path);
        assert.equal(record.parent_id, database.id);
        assert.match(record.id, /rc$/);
        assert.deepEqual(fields[marks[1]!.id], {
          type: 'boolean',
          value: true,
        });
        assert.equal(metadata?.['notion.id'], id(String(index + 1)));
      }
      assert.equal(recordAt(reworded).name, 'Shot 12');
      assert.match(body(added[0]!), /text of a twin/);
      assert.match(body(added[1]!), /text of a shot/);
      const valuesAt = (path: string) =>
        Object.fromEntries(
          Object.entries(recordAt(path).fields).map(([field, { value }]) => [
            fields[field]!.name,
            value,
          ])
        );
      assert.equal(valuesAt(reworded).State, 'Shut');
      assert.equal(valuesAt(twin).Note, 'a link');
      // The rows of the table are as they were, and none has the mark.
      for (const [index, note] of [
        'https://example.com/1',
        'https://example.com/2',
        '',
      ].entries()) {
        const kept = tasks + '#row-' + index;
        assert.equal(valuesAt(kept).Note, note);
        assert.equal(marks[1]!.id in recordAt(kept).fields, false);
      }
      // What was in the page is in the row, and a link to it leads there.
      assert.equal(fetch(sub)!.parent_id, added[1]!.id);
      assert(body(fetch(home)!).includes(added[0]!.id));
      assert.deepEqual(
        summary.addedRowPages!.map(({ path, reason, markedBy }) => [
          path,
          reason,
          markedBy,
        ]),
        [
          [reworded, 'no-row', mark + ' (2)'],
          [twin, 'several-pages', mark + ' (2)'],
        ]
      );
      assert.deepEqual(
        summary.looseRowPages!.map(({ path, notAdded }) => [path, notAdded]),
        [
          [form, 'fits-no-row'],
          [bare, 'empty'],
        ]
      );
      const holder = fetch('#pages-without-row/' + tasks + '#')!;
      assert.equal(fetch(form)!.parent_id, holder.id);
      assert.equal(fetch(bare)!.parent_id, holder.id);
      assert.equal(summary.rowsWithoutPage, 3);
      const listed = planDifferences(summary).filter(
        ({ code }) => code === 'row-page-added-as-row'
      );
      assert.equal(listed.length, 2);
      assert.match(listed[0]!.message!, /may hold that row twice/);
    }
  );
});

test('makes no column of marks where no row was added', async () => {
  const id = (digit: string) => digit.repeat(32);
  const tasks = csvFile('Tasks', id('a'));
  await planZipRows(
    {
      [tasks]: 'Name,State\nRow,Open',
      ['Tasks/' + rowFile('Row', id('1'))]:
        propertyRows([['text', 'State', 'Open']]) + page('<p>text</p>'),
      // Every row has its page, so this one is most likely a template.
      ['Tasks/' + rowFile('Form', id('2'))]:
        propertyRows([['text', 'State', '']]).replace('>Row<', '>Form<') +
        page('<p>fill in</p>'),
    },
    (summary, fetch) => {
      const table = attributes(fetch(tasks)!);
      assert(table.type === 'database');
      assert.deepEqual(
        Object.values(table.fields).map(({ name }) => name),
        ['State']
      );
      assert.equal(summary.addedRowPages, undefined);
      assert.equal(
        attributes(fetch('Tasks/' + rowFile('Form', id('2')))!).type,
        'page'
      );
    }
  );
});

test('tells rows without a page from rows whose page is not known', async () => {
  const id = (digit: string) => digit.repeat(32);
  const row = (columns: string[]) =>
    propertyRows(columns.map((name) => ['text', name, 'x']));
  const links = csvFile('Links', id('a'));
  const times = csvFile('Times', id('b'));
  const first = csvFile('Same', '1111' + 'c'.repeat(24) + '2222');
  const second = csvFile('Same', '3333' + 'd'.repeat(24) + '4444');
  const nameless = csvFile(
    'Untitled Database',
    '5555' + 'f'.repeat(24) + '6666'
  );
  const other = csvFile('Other', id('e'));
  await planZipRows(
    {
      // A title that is a link is a URL in the CSV and a text on the page.
      [links]:
        'Name,Step\nhttps://example.com/1,x\nhttps://example.com/2,x\nhttps://example.com/3,x',
      ['Links/' + rowFile('Shot 1', id('1'))]: row(['Step']),
      ['Links/' + rowFile('Shot 2', id('2'))]: row(['Step']),
      // Rows without a title, each with a page.
      [times]: 'Name,Start\n,1\n,2',
      ['Times/' + rowFile('Untitled', id('3'))]: row(['Start']),
      ['Times/' + rowFile('Untitled', id('4'))]: row(['Start']),
      // Two databases of one name. The folder has digits of the second ID.
      [first]: 'Name,Size\nBrush,1\nBrush,2',
      [second]: 'Name,Size\nBrush,1\nBrush,2',
      ['Same 3333-4444/' + rowFile('Brush', id('5'))]: row(['Size']),
      // A database without a name keeps its rows in "Untitled". The date in
      // the title is worded differently in the CSV.
      [nameless]: 'Name,Size\n"July 1, 2026",1',
      ['Untitled 5555-6666/' + rowFile('@2026-07-01', id('7'))]: row(['Size']),
      // The database of this page is not in the export.
      ['Elsewhere/' + rowFile('Lone', id('6'))]: row(['Size', 'Maker']),
      [other]: 'Name,Size\nLone,1',
    },
    (summary) => {
      assert.deepEqual(summary.rowsWithoutBody, [
        { path: other, name: 'Other', rows: ['Lone'] },
        { path: first, name: 'Same', rows: ['Brush', 'Brush'] },
      ]);
      assert.deepEqual(summary.rowsWithUndecidedBody, [
        {
          path: links,
          name: 'Links',
          rows: [1, 2, 3].map((n) => 'https://example.com/' + n),
          pages: 2,
        },
        { path: second, name: 'Same', rows: ['Brush', 'Brush'], pages: 1 },
        {
          path: times,
          name: 'Times',
          rows: ['Untitled (row 1)', 'Untitled (row 2)'],
          pages: 2,
        },
        {
          path: nameless,
          name: 'Untitled Database',
          rows: ['July 1, 2026'],
          pages: 1,
        },
      ]);
      const listed = planDifferences(summary).filter(
        ({ code }) => code === 'row-body-undecided'
      );
      assert.equal(listed.length, 4);
      assert.match(listed[0]!.message!, /At least 1 of the rows/);
      assert.doesNotMatch(listed[2]!.message!, /At least/);
    }
  );
});

test('leaves ambiguous names and competing CSV claims unpaired', async () => {
  const first = 'Shared aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.html';
  const second = 'Shared bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.html';
  await planZipRows(
    {
      'Alpha.csv':
        'Name,Body page\nShared,\nClaim,Claim.html\nRepeat,\nRepeat,\nTable claim,Table claim.html',
      'Beta.csv': 'Name,Body page\nClaim,Claim.html\nShared,',
      [first]: page('<p>First possible body</p>'),
      [second]: page('<p>Second possible body</p>'),
      'Claim.html': page('<p>Two databases claim this body</p>'),
      'Repeat.html': page('<p>Two rows in one database claim this body</p>'),
      'Table claim.html': page(
        '<p>A CSV and an independent HTML table claim this body</p>'
      ),
      'Independent.html': page(
        '<table class="collection-content"><tr><th>Name</th></tr>' +
          '<tr><td><a href="Table%20claim.html">Table claim</a></td></tr></table>'
      ),
    },
    (summary, fetch, body) => {
      for (const path of [
        first,
        second,
        'Claim.html',
        'Repeat.html',
        'Table claim.html',
      ])
        assert.equal(attributes(fetch(path)!).type, 'page');
      assert(
        body(fetch('Claim.html')!).includes('Two databases claim this body')
      );
      // The overlapping table cannot establish a distinct source database.
      // Keep its exported cells and the independently preserved body.
      assert.equal(summary.records, 7);
      assert.equal(attributes(fetch('Independent.html')!).type, 'page');
      assert(body(fetch('Independent.html')!).includes('Table claim'));
      assert.equal(attributes(fetch('Alpha.csv#row-0')!).type, 'record');
      assert.equal(attributes(fetch('Beta.csv#row-0')!).type, 'record');
      assert(
        summary.warnings.some((warning) => warning.includes('7 CSV rows'))
      );
    }
  );
});

test('keeps folder and exact Notion ID associations without guessing on duplicates', async () => {
  const manual = 'Manual body bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.html';
  await planZipRows(
    {
      'Alpha.csv':
        'Name,Body page\nInstall,missing.html\nManual,https://app.notion.com/p/test/Manual-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\nRepeat,\nRepeat,\n' +
        'Café,'.normalize('NFD'),
      'Beta.csv': 'Name\nManual body',
      'Alpha/Install.html': page('<p>Folder body</p>'),
      ['Alpha/Café.html'.normalize('NFD')]: page(
        '<p>Normalized folder body</p>'
      ),
      'Install.html': page('<p>Unrelated flat page</p>'),
      [manual]: page('<p>Explicit body</p>'),
      'Alpha/Repeat.html': page(
        '<p>Two equal rows in the folder fit this body</p>'
      ),
      'Conflicts.csv': 'Name\nSetup',
      'Conflicts.html': page(
        '<table class="collection-content"><tr><th>Name</th></tr>' +
          '<tr><td><a href="Flat%20setup.html">Setup</a></td></tr></table>'
      ),
      'Conflicts/Setup.html': page('<p>Folder candidate</p>'),
      'Flat setup.html': page('<p>Different candidate from the HTML table</p>'),
    },
    (summary, fetch, body) => {
      for (const path of ['Alpha/Install.html', manual]) {
        const record = fetch(path)!;
        assert.equal(attributes(record).type, 'record');
        assert.equal(record.parent_id, fetch('Alpha.csv')!.id);
      }
      assert(body(fetch('Alpha/Install.html')!).includes('Folder body'));
      assert.equal(attributes(fetch('Alpha/Café.html')!).type, 'record');
      assert(body(fetch(manual)!).includes('Explicit body'));
      assert.equal(attributes(fetch('Install.html')!).type, 'page');
      // The rows are equal in every column, so either is right.
      assert.equal(attributes(fetch('Alpha/Repeat.html')!).type, 'record');
      assert.equal(attributes(fetch('Beta.csv#row-0')!).type, 'record');
      assert.equal(attributes(fetch('Conflicts.html#row-0')!).type, 'record');
      assert.equal(attributes(fetch('Conflicts/Setup.html')!).type, 'page');
      assert.equal(attributes(fetch('Flat setup.html')!).type, 'page');
      assert.equal(summary.records, 7);
      assert(
        summary.warnings.some((warning) => warning.includes('3 CSV rows'))
      );
    }
  );
});

const rowFile = (name: string, id: string) => name + ' ' + id + '.html';
const csvFile = (name: string, id: string) => name + ' ' + id + '.csv';
const rowLink = (path: string, label: string) =>
  `<a href="${encodeURIComponent(path)}">${label}</a>`;
const exportedTable = (
  ownerId: string,
  caption: string,
  columns: string[],
  rows: { id?: string; cells: string[] }[]
) =>
  `<div id="${ownerId}"><table class="collection-content"><caption>${caption}</caption><tr>${columns.map((column) => `<th>${column}</th>`).join('')}</tr>` +
  rows
    .map(
      ({ id, cells }) =>
        `<tr${id ? ` id="${id}"` : ''}>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`
    )
    .join('') +
  '</table></div>';

test('binds a repeated body to the exact owning CSV row regardless of export order', async () => {
  const owner = 'a'.repeat(32);
  const record = 'b'.repeat(32);
  const csv = csvFile('Tasks', owner);
  const html = rowFile('Task', record);
  const title = rowLink(html, 'Task');
  const views = [
    exportedTable(
      'c'.repeat(32),
      'Board copy',
      ['Name', 'Status'],
      [{ id: record, cells: [title, 'Open'] }]
    ),
    exportedTable(
      owner,
      'Owning view',
      ['Name', 'Priority', 'Status'],
      [{ id: record, cells: [title, 'High', 'Open'] }]
    ),
    exportedTable(
      'd'.repeat(32),
      'Dashboard copy',
      ['Name', 'Status'],
      [{ id: record, cells: [title, 'Open'] }]
    ),
  ];
  for (const reverse of [false, true]) {
    await planZipRows(
      {
        'Dashboard.html': page(
          '<p>Dashboard</p>' + (reverse ? [...views].reverse() : views).join('')
        ),
        [csv]: 'Name,Status,Priority\nTask,Done,Low\nTask,Open,High',
        [html]: page('<p>Original task body</p>'),
      },
      (summary, fetch, body) => {
        const original = fetch(html)!;
        assert.equal(original.parent_id, fetch(csv)!.id);
        assert(body(original).includes('Original task body'));
        const recordAttributes = attributes(original);
        assert(recordAttributes.type === 'record');
        assert.deepEqual(
          Object.values(recordAttributes.fields).map(({ value }) => value),
          ['Open', 'High']
        );
        assert.equal(fetch(csv + '#row-1'), undefined);
        const view = attributes(fetch(csv + '#table-view')!);
        assert(view.type === 'database_view');
        assert.deepEqual(view.manualRowOrder, [
          fetch(csv + '#row-0')!.id,
          original.id,
        ]);
        assert.equal(summary.linkedDatabaseViews, 3);
        const dashboard = body(fetch('Dashboard.html')!);
        for (const index of views.keys()) {
          const path = 'Dashboard.html#inline-db-' + index;
          assert.equal(fetch(path), undefined);
          const linked = fetch(path + '#linked-view')!;
          assert(dashboard.includes(linked.id));
          const projection = attributes(linked);
          assert.equal(projection.type, 'database_view');
          assert.deepEqual(projection.recordIds, [original.id]);
        }
        assert.deepEqual(summary.rowBodyDifferences, []);
      },
      reverse
    );
  }
});

test('two views of one database keep the rows they both list', async () => {
  // Notion exports every view of a database as its own table, and each
  // table carries the database's id. A body listed by more than one of
  // them is not a contested body: the views mirror the database, they do
  // not own its rows. The CSV row still has to come out unique.
  const owner = 'a'.repeat(32);
  const first = 'b'.repeat(32);
  const second = 'c'.repeat(32);
  const csv = csvFile('Tasks', owner);
  const bodies = [rowFile('Alpha', first), rowFile('Beta', second)];
  const rows = [
    { id: first, cells: [rowLink(bodies[0]!, 'Alpha'), 'Open'] },
    { id: second, cells: [rowLink(bodies[1]!, 'Beta'), 'Done'] },
  ];
  await planZipRows(
    {
      'Board.html': page(
        '<p>Board</p>' +
          exportedTable(owner, 'By status', ['Name', 'Status'], rows) +
          exportedTable(owner, 'By date', ['Name', 'Status'], rows)
      ),
      [csv]: 'Name,Status\nAlpha,Open\nBeta,Done',
      [bodies[0]!]: page('<p>Alpha body</p>'),
      [bodies[1]!]: page('<p>Beta body</p>'),
    },
    (summary, fetch, body) => {
      const texts = ['Alpha body', 'Beta body'];
      for (const [index, path] of bodies.entries()) {
        const node = fetch(path)!;
        assert.equal(attributes(node).type, 'record');
        assert.equal(node.parent_id, fetch(csv)!.id);
        assert(body(node).includes(texts[index]!));
      }
      assert.equal(summary.records, 2);
      assert.equal(summary.linkedDatabaseViews, 2);
      assert.deepEqual(summary.rowBodyDifferences, []);
    }
  );
});

test('two views that disagree about a body leave it where it was', async () => {
  // The views agree on the database but not on the row, so the row is
  // still unsettled and the body keeps its own place.
  const owner = 'a'.repeat(32);
  const first = 'b'.repeat(32);
  const csv = csvFile('Tasks', owner);
  const shared = rowFile('Alpha', first);
  await planZipRows(
    {
      'Board.html': page(
        exportedTable(
          owner,
          'By status',
          ['Name', 'Status'],
          [{ id: first, cells: [rowLink(shared, 'Alpha'), 'Open'] }]
        ) +
          exportedTable(
            owner,
            'By date',
            ['Name', 'Status'],
            [{ id: first, cells: [rowLink(shared, 'Alpha'), 'Done'] }]
          )
      ),
      [csv]: 'Name,Status\nAlpha,Open\nAlpha,Done',
      [shared]: page('<p>Alpha body</p>'),
    },
    (summary, fetch, body) => {
      const node = fetch(shared)!;
      assert.equal(attributes(node).type, 'page');
      assert(body(node).includes('Alpha body'));
      assert.deepEqual(
        summary.rowBodyDifferences.map(({ code }) => code),
        ['row-body-csv-row-unconfirmed']
      );
    }
  );
});

test('a view with no matching CSV row cannot substitute another source row', async () => {
  const owner = 'a'.repeat(32);
  const rowId = 'b'.repeat(32);
  const csv = csvFile('Tasks', owner);
  const shared = rowFile('Alpha', rowId);
  await planZipRows(
    {
      'Board.html': page(
        '<p>Board</p>' +
          exportedTable(
            owner,
            'Current',
            ['Name', 'Status'],
            [{ id: rowId, cells: [rowLink(shared, 'Alpha'), 'Open'] }]
          ) +
          exportedTable(
            owner,
            'Stale',
            ['Name', 'Status'],
            [{ id: rowId, cells: [rowLink(shared, 'Alpha'), 'Archived'] }]
          )
      ),
      [csv]: 'Name,Status\nAlpha,Open\nAlpha,Done',
      [shared]: page('<p>Alpha body</p>'),
    },
    (summary, fetch, body) => {
      const database = fetch(csv)!;
      const record = fetch(shared)!;
      const attrs = attributes(record);
      assert(attrs.type === 'record');
      assert.equal(record.parent_id, database.id);
      assert.deepEqual(
        Object.values(attrs.fields).map(({ value }) => value),
        ['Open']
      );
      assert.match(body(record), /Alpha body/);
      assert.equal(summary.databases, 1);
      assert.equal(summary.records, 2);
      assert.equal(summary.linkedDatabaseViews, 2);
    }
  );
});

test('two views can confirm the same source in a folded folder collision', async () => {
  const foldedId = '3'.repeat(32);
  const ordinaryId = '5'.repeat(32);
  const rowId = '4'.repeat(32);
  const folded =
    'Cuts/Untitled ' + '2'.repeat(32) + '_Shots ' + foldedId + '.csv';
  const ordinary = 'Cuts/Untitled/Shots ' + ordinaryId + '.csv';
  const row = 'Cuts/Untitled/Shots/Shot A ' + rowId + '.html';
  const href = row.split('/').map(encodeURIComponent).join('/');
  const rows = [
    { id: rowId, cells: ['<a href="' + href + '">Shot A</a>', 'Red'] },
  ];
  const files = {
    [folded]: 'Name,State\nShot A,Red',
    [ordinary]: 'Name,State\nShot A,Red',
    'Board.html': page(
      '<p>Board</p>' +
        exportedTable(ordinaryId, 'By state', ['Name', 'State'], rows) +
        exportedTable(ordinaryId, 'By title', ['Name', 'State'], rows)
    ),
    [row]: page('<p>Original row body</p>'),
  };
  for (const reverse of [false, true]) {
    await planZipRows(
      files,
      (summary, fetch, body) => {
        const owner = fetch(ordinary)!;
        const other = fetch(folded)!;
        const record = fetch(row)!;
        const board = body(fetch('Board.html')!);
        assert.equal(summary.databases, 2);
        assert.equal(summary.records, 2);
        assert.equal(attributes(record).type, 'record');
        assert.equal(record.parent_id, owner.id);
        assert.match(body(record), /Original row body/);
        assert.equal(summary.linkedDatabaseViews, 2);
        assert(board.includes(owner.id));
        assert(!board.includes(other.id));
        assert.deepEqual(summary.rowBodyDifferences, []);
      },
      reverse
    );
  }
});

test('retains bodies when the owner or exact CSV row cannot be determined', async () => {
  const alpha = 'a'.repeat(32);
  const beta = 'b'.repeat(32);
  const same = 'c'.repeat(32);
  const duplicate = 'd'.repeat(32);
  const samePage = rowFile('Shared', same);
  const duplicatePage = rowFile('Duplicate', duplicate);
  const alphaPath = csvFile('Alpha', alpha);
  const betaPath = csvFile('Beta', beta);
  const view = (
    id: string,
    name: string,
    row: string,
    path: string,
    title: string
  ) =>
    exportedTable(
      id,
      name,
      ['Name', 'Status'],
      [{ id: row, cells: [rowLink(path, title), 'Open'] }]
    );
  await planZipRows(
    {
      'Views.html': page(
        '<p>Views</p>' +
          view(alpha, 'Alpha view', same, samePage, 'Shared') +
          view(beta, 'Beta view', same, samePage, 'Shared') +
          view(alpha, 'Another view', duplicate, duplicatePage, 'Duplicate')
      ),
      [alphaPath]: 'Name,Status\nShared,Open\nDuplicate,Open\nDuplicate,Open',
      [betaPath]: 'Name,Status\nShared,Open',
      [samePage]: page('<p>Shared notes</p>'),
      [duplicatePage]: page('<p>Distinct notes with duplicate CSV rows</p>'),
    },
    (summary, fetch, body) => {
      for (const path of [samePage, duplicatePage]) {
        const original = fetch(path)!;
        assert.equal(attributes(original).type, 'page');
        assert.equal(original.parent_id, fetch('#unresolved-parents')!.id);
        assert(summary.unresolvedParents.includes(original.path));
      }
      assert(body(fetch(samePage)!).includes('Shared notes'));
      assert(body(fetch(duplicatePage)!).includes('Distinct notes'));
      assert.deepEqual(summary.rowBodyDifferences, [
        {
          code: 'row-body-csv-row-unconfirmed',
          path: duplicatePage,
          databasePath: alphaPath,
          reason: 'no-row-matched',
        },
        {
          code: 'row-body-owner-unconfirmed',
          path: samePage,
          reason: 'several-owners',
        },
      ]);
      const view = attributes(fetch(alphaPath + '#table-view')!);
      assert(view.type === 'database_view');
      assert.deepEqual(
        view.manualRowOrder,
        [0, 1, 2].map((index) => fetch(alphaPath + '#row-' + index)!.id)
      );
      // The exact declared database IDs survive unconfirmed body assignments.
      for (const index of [0, 1, 2]) {
        assert.equal(fetch('Views.html#inline-db-' + index), undefined);
        assert.equal(
          fetch('Views.html#inline-db-' + index + '#row-0'),
          undefined
        );
      }
      const views = body(fetch('Views.html')!);
      assert(views.includes(fetch(alphaPath)!.id));
      assert(views.includes(fetch(betaPath)!.id));
    }
  );
});

test('keeps related-column links, self links, and mutually nested table claims from becoming bodies', async () => {
  const first = '1'.repeat(32);
  const second = '2'.repeat(32);
  const self = '3'.repeat(32);
  const firstPage = rowFile('First', first);
  const secondPage = rowFile('Second', second);
  const selfPage = rowFile('Self', self);
  const table = (id: string, path: string, title: string) =>
    exportedTable(
      '4'.repeat(32),
      'Inline',
      ['Name'],
      [{ id, cells: [rowLink(path, title)] }]
    );
  await planZipRows(
    {
      [firstPage]: page(
        '<p>First body</p>' + table(second, secondPage, 'Second')
      ),
      [secondPage]: page(
        '<p>Second body</p>' + table(first, firstPage, 'First')
      ),
      [selfPage]: page(table(self, selfPage, 'Self')),
      'Related.html': page(
        exportedTable(
          '5'.repeat(32),
          'References',
          ['Name', 'Related'],
          [{ cells: ['Note', rowLink('Reference.html', 'Reference')] }]
        )
      ),
      'Reference.html': page('<p>Ordinary related page</p>'),
    },
    (summary, fetch, body) => {
      for (const path of [firstPage, secondPage, selfPage, 'Reference.html']) {
        const original = fetch(path)!;
        assert.equal(attributes(original).type, 'page');
        assert.equal(original.parent_id, fetch('#unresolved-parents')!.id);
        assert(summary.unresolvedParents.includes(original.path));
      }
      assert(body(fetch('Reference.html')!).includes('Ordinary related page'));
      assert.deepEqual(
        summary.rowBodyDifferences.map(({ path }) => path),
        [firstPage, secondPage, selfPage].sort()
      );
      assert(
        summary.rowBodyDifferences.every(
          ({ code }) => code === 'row-body-owner-unconfirmed'
        )
      );
    }
  );
});

test('ZIP parts share one page-ID map and preserve the exported table shape', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'tsuzunowa-notion-bulk-'));
  try {
    const first = new Zip();
    first.addFile(
      'Top.html',
      Buffer.from(page('<p><a href="Top/A.html">A</a></p>'))
    );
    first.addFile(
      'Top/A.html',
      Buffer.from(
        page('<p>Jump <a href="B.html">B</a></p><img src="cover.png">')
      )
    );
    first.addFile('Top/cover.png', Buffer.from([1, 2, 3]));
    const second = new Zip();
    second.addFile(
      'Top/B.html',
      Buffer.from(page('<p>Return <a href="A.html">A</a></p>'))
    );
    second.addFile(
      'Top/Tasks.html',
      Buffer.from(
        page(
          '<table class="collection-content"><tr><th width="160">Name</th><th style="width: 240px;">Status</th></tr>' +
            '<tr><td>First</td><td>Open</td></tr><tr><td>Second</td><td>Done</td></tr></table>'
        )
      )
    );
    const wrapped = new Zip();
    wrapped.addFile('Export-Part-1.zip', first.toBuffer());
    wrapped.addFile('Export-Part-2.zip', second.toBuffer());
    const path = join(temporary, 'export.zip');
    wrapped.writeZip(path);

    await withCheckpoint(temporary, (db) =>
      withArchive(path, temporary, limits, async (archive) => {
        const summary = await buildPlan(db, archive, 'Migration');
        assert.equal(summary.rewrittenLinks, 3);
        assert.equal(summary.records, 2);
        assert.equal(summary.attachments, 1);
        const fetch = (path: string) =>
          db
            .prepare('SELECT * FROM nodes WHERE path=?')
            .get(path) as PlannedNode;
        const a = fetch('Top/A.html');
        const b = fetch('Top/B.html');
        assert.equal(a.parent_id, fetch('Top.html').id);
        const aBody = new YDoc(
          [...bodyMutations(db, a.id)].map(({ data }) => data.data)
        ).getObject();
        const bBody = new YDoc(
          [...bodyMutations(db, b.id)].map(({ data }) => data.data)
        ).getObject();
        assert(JSON.stringify(aBody).includes(plannedHref(b.id)));
        assert(JSON.stringify(bBody).includes(plannedHref(a.id)));
        const view = attributes(fetch('Top/Tasks.html#table-view'));
        assert(view.type === 'database_view');
        assert.equal(view.layout, 'table');
        assert.equal(view.nameWidth, 160);
        assert.deepEqual(view.manualRowOrder, [
          fetch('Top/Tasks.html#row-0').id,
          fetch('Top/Tasks.html#row-1').id,
        ]);
        assert(
          Object.values(view.fields ?? {}).some(({ width }) => width === 240)
        );
      })
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('the archive cap also covers wrapper entries', async () => {
  const temporary = await mkdtemp(
    join(tmpdir(), 'tsuzunowa-notion-bulk-limit-')
  );
  try {
    const part = new Zip();
    part.addFile('A.html', Buffer.from(page('<p>A</p>')));
    const archive = new Zip();
    archive.addFile('Export-Part-1.zip', part.toBuffer());
    const path = join(temporary, 'export.zip');
    archive.writeZip(path);
    await assert.rejects(
      withArchive(path, temporary, { ...limits, maxEntries: 1 }, async () => {
        assert.fail('Unexpected archive within limit');
      }),
      /entry or expanded-byte limit/
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('attachments above the configured limit are listed and kept as text', async () => {
  const temporary = await mkdtemp(
    join(tmpdir(), 'tsuzunowa-notion-bulk-oversized-')
  );
  try {
    const zip = new Zip();
    zip.addFile(
      'Top.html',
      Buffer.from(
        page(
          '<p><img src="Top/small.png"></p>' +
            '<p><a href="Top/clip.mov" download="clip.mov">clip.mov</a></p>' +
            '<p><a href="Top/clip.mov" download="clip.mov">again</a></p>'
        )
      )
    );
    zip.addFile('Top/small.png', Buffer.from([1, 2, 3]));
    zip.addFile('Top/clip.mov', Buffer.alloc(4096, 7));
    const path = join(temporary, 'export.zip');
    zip.writeZip(path);

    await withCheckpoint(temporary, (db) =>
      withArchive(path, temporary, limits, async (archive) => {
        const summary = await buildPlan(db, archive, 'Migration', 1024);
        assert.equal(summary.attachments, 1);
        assert.equal(summary.attachmentBytes, 3);
        assert.deepEqual(summary.oversizedFiles, [
          { path: 'Top/clip.mov', name: 'clip.mov', size: 4096 },
        ]);
        assert(
          summary.warnings.some((warning) =>
            warning.includes('exceed the configured one-file limit')
          )
        );
        const top = db
          .prepare('SELECT * FROM nodes WHERE path=?')
          .get('Top.html') as PlannedNode;
        const body = JSON.stringify(
          new YDoc(
            [...bodyMutations(db, top.id)].map(({ data }) => data.data)
          ).getObject()
        );
        assert(body.includes('clip.mov'));
        assert(!body.includes('Top/clip.mov'));
      })
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

const exported = (name: string, digit: string, ext = 'html') =>
  name + ' ' + digit.repeat(32) + '.' + ext;
const childBlock = (href: string, digit: string) =>
  `<figure class="link-to-page" id="${digit.repeat(32)}"><a href="${encodeURI(href)}">Child</a></figure>`;

test('keeps an exact folder parent ahead of an ID-less name collision', async () => {
  const exact = 'Parent.html';
  const alias = exported('Parent', 'a');
  const child = 'Parent/Child.html';
  for (const reverse of [false, true]) {
    await planZipRows(
      {
        [exact]: page('Exact parent'),
        [alias]: page('Other page'),
        [child]: page('Child'),
      },
      (_summary, fetch) => {
        assert.equal(fetch(child)!.parent_id, fetch(exact)!.id);
      },
      reverse
    );
  }
});

test('compares a present empty cell without guessing values for malformed HTML rows', async () => {
  const owner = 'a'.repeat(32);
  const id = 'b'.repeat(32);
  const csv = csvFile('Jobs', owner);
  const bodyPath = rowFile('Task', id);
  const title = '<td>' + rowLink(bodyPath, 'Task') + '</td>';
  const cells = '<td>Open</td><td></td>';
  const cases = [
    { label: 'present empty cell', row: title + cells, attaches: true },
    {
      label: 'nested table stays inside its cell',
      row: title + '<td><table><tr><td>Open</td></tr></table></td><td></td>',
      attaches: true,
    },
    { label: 'absent cell', row: title + '<td>Open</td>', attaches: false },
    { label: 'omitted middle cell', row: title + '<td></td>', attaches: false },
    {
      label: 'spanning cell',
      row: title + '<td>Open</td><td colspan="2"></td>',
      attaches: false,
    },
    {
      label: 'prior row spans into this row',
      row: title + cells,
      prefix: '<tr><td rowspan="2">Previous row</td><td></td><td></td></tr>',
      attaches: false,
    },
    {
      label: 'missing CSV field',
      row: title + '<td>Open</td><td>Alice</td>',
      csvRows: 'Task,Open,Alice,First\nTask,Open',
      attaches: false,
    },
  ];
  for (const { label, row, prefix, csvRows, attaches } of cases) {
    const html =
      '<p>View</p><div id="' +
      owner +
      '"><table class="collection-content">' +
      '<tr><th>Name</th><th>Status</th><th>Owner</th></tr>' +
      (prefix ?? '') +
      '<tr id="' +
      id +
      '">' +
      row +
      '</tr></table></div>';
    await planZipRows(
      {
        'View.html': page(html),
        [csv]:
          'Name,Status,Owner,Hidden\n' +
          (csvRows ?? 'Task,Open,,First\nTask,Open,Alice,Second'),
        [bodyPath]: page('Keep this body associated only when confirmed'),
      },
      (summary, fetch, body) => {
        const item = fetch(bodyPath)!;
        assert.equal(
          attributes(item).type,
          attaches ? 'record' : 'page',
          label
        );
        assert(
          body(item).includes('Keep this body associated only when confirmed'),
          label
        );
        assert.equal(fetch(csv + '#row-0') === undefined, attaches, label);
        assert(fetch(csv + '#row-1'), label);
        if (attaches) {
          const displayed = attributes(
            fetch('View.html#inline-db-0#linked-view')!
          );
          assert.equal(displayed.type, 'database_view');
          assert.deepEqual(displayed.recordIds, [item.id], label);
        }
        assert.deepEqual(
          summary.rowBodyDifferences,
          attaches
            ? []
            : [
                {
                  code: 'row-body-csv-row-unconfirmed',
                  path: bodyPath,
                  databasePath: csv,
                  reason: 'no-row-matched',
                },
              ],
          label
        );
      }
    );
  }
});

test('restores ID-less folders, CSV bodies and children linked from records', async () => {
  const top = exported('Export/Top', '1');
  const db = exported('Export/Top/Tasks', '2', 'csv');
  const row = exported('Export/Top/Tasks/Task', '3');
  const child = exported('Export/Top/Tasks/Task/Sub', '4');
  const loose = exported('Export/Top/Tasks/Loose', '5');
  const plain = exported('Export/Top/Plain', '6');
  const linked = exported('Export/Top/Linked', '7');
  await planZipRows(
    {
      [top]: page(childBlock(exported('Top/Linked', '7'), '7')),
      [db]: 'Name,State\nTask,Open',
      [row]: page(childBlock(exported('Task/Sub', '4'), '4')),
      [child]: page('nested'),
      [loose]: page('unmatched'),
      [plain]: page('plain'),
      [linked]: page('linked'),
    },
    (summary, fetch) => {
      assert.equal(fetch(db)!.parent_id, fetch(top)!.id);
      assert.equal(fetch(row)!.parent_id, fetch(db)!.id);
      assert.equal(attributes(fetch(row)!).type, 'record');
      assert.equal(fetch(db + '#row-0'), undefined);
      assert.equal(fetch(child)!.parent_id, fetch(row)!.id);
      assert.equal(fetch(plain)!.parent_id, fetch(top)!.id);
      assert.equal(fetch(linked)!.parent_id, fetch(top)!.id);
      const beside = fetch('#pages-without-row/' + db + '#')!;
      assert.equal(fetch(loose)!.parent_id, beside.id);
      assert.equal(beside.parent_id, fetch(top)!.id);
      assert.equal(summary.looseRowPages![0]!.path, loose);
    }
  );
});

test('keeps ambiguous folders, duplicate rows and conflicting links unresolved', async () => {
  const a = exported('A', '1');
  const b = exported('B', '2');
  const child = exported('A/Child', '3');
  const db = exported('Tasks', '4', 'csv');
  const row = exported('Tasks/Work', '5');
  const ambiguous = exported('Same/Child', '6');
  const link = childBlock(child, '3');
  await planZipRows(
    {
      [a]: page(link),
      [b]: page(link),
      [child]: page('child'),
      [db]: 'Name,State\nWork,Open\nWork,Done',
      [row]: page('work'),
      [exported('Same', '7')]: page('one'),
      [exported('Same', '8')]: page('two'),
      [ambiguous]: page('child'),
    },
    (summary, fetch) => {
      for (const path of [child, row, ambiguous])
        assert.equal(fetch(path)!.parent_id, fetch('#unresolved-parents')!.id);
      assert.deepEqual(
        summary.unresolvedParents,
        [child, row, ambiguous].sort()
      );
      assert(fetch(db + '#row-0'));
      assert(fetch(db + '#row-1'));
      assert.deepEqual(summary.ambiguousFolderParents, [ambiguous]);
      assert(summary.warnings.some((w) => w.includes('conflicting parent')));
    }
  );
});

test('does not close a cycle or replace stronger child and row links', async () => {
  const top = exported('Top', '1');
  const inner = exported('Top/Inner', '2');
  const other = exported('Other', '3');
  const child = exported('Top/Child', '4');
  const db = exported('Tasks', '5', 'csv');
  const row = exported('Tasks/Task', '6');
  const exact = exported('Explicit', '7');
  await planZipRows(
    {
      [top]: page('top'),
      [inner]: page(childBlock('../' + top, '1')),
      [other]: page(childBlock(child, '4')),
      [child]: page('child'),
      [db]: 'Name,Body page\nTask,' + exact,
      [row]: page('loose'),
      [exact]: page('body'),
    },
    (summary, fetch) => {
      // The link in Top/Inner points up out of its own folder, so it is a
      // reference. The folder hierarchy stands and no cycle is created.
      assert.equal(fetch(top)!.parent_id, summary.rootId);
      assert.equal(fetch(inner)!.parent_id, fetch(top)!.id);
      assert.equal(fetch(child)!.parent_id, fetch(other)!.id);
      assert.equal(fetch(exact)!.parent_id, fetch(db)!.id);
      assert.equal(fetch(row)!.parent_id, fetch('#unresolved-parents')!.id);
      assert(!summary.warnings.some((w) => w.includes('cyclic Notion folder')));
    }
  );
});

test('matches a unique projection of reordered fields without editing exported values', async () => {
  const owner = 'a'.repeat(32),
    id = 'b'.repeat(32),
    rel = 'c'.repeat(32);
  const csv = csvFile('Jobs', owner),
    bodyPath = rowFile('Task', id);
  const url = 'https://docs.example.org/item-' + rel;
  const html = exportedTable(
    owner,
    'Tasks',
    ['Done', 'Name', 'Labels', 'Related'],
    [
      {
        id,
        cells: [
          '<span class="checkbox-on"></span>',
          rowLink(bodyPath, 'Task'),
          '<span class="selected-value">A</span><span class="selected-value">B</span>',
          rowLink(rowFile('Source', rel), 'Source'),
        ],
      },
    ]
  );
  for (const reverse of [false, true])
    await planZipRows(
      {
        'View.html': page('<p>View</p>' + html),
        [csv]:
          'Name,Done,Labels,Related,Hidden\nTask,Yes,"A, B",' +
          url +
          ',Keep\nTask,No,"A, B",' +
          url +
          ',Other',
        [bodyPath]: page('Original'),
      },
      (summary, fetch, body) => {
        const record = fetch(bodyPath)!;
        assert.equal(record.parent_id, fetch(csv)!.id);
        const attrs = attributes(record);
        assert(attrs.type === 'record');
        assert.deepEqual(
          Object.values(attrs.fields).map((x) => x.value),
          ['Yes', 'A, B', url, 'Keep']
        );
        assert.equal(fetch(csv + '#row-0'), undefined);
        assert(fetch(csv + '#row-1'));
        assert.equal(fetch('View.html#inline-db-0'), undefined);
        assert(body(fetch('View.html')!).includes(fetch(csv)!.id));
        assert.deepEqual(summary.rowBodyDifferences, []);
      },
      reverse
    );
});

test('defers hidden-column ties, title-only views and conflicting relations', async () => {
  const owner = '1'.repeat(32),
    csv = csvFile('Tasks', owner);
  const make = (
    digit: string,
    title: string,
    columns: string[],
    cells: string[]
  ) =>
    exportedTable(
      owner,
      title,
      ['Name', ...columns],
      [{ id: digit.repeat(32), cells: [title, ...cells] }]
    );
  const paths = ['Duplicate', 'Title', 'Wrong', 'Empty'].map((v, i) =>
    rowFile(v, String(i + 2).repeat(32))
  );
  await planZipRows(
    {
      [csv]:
        'Name,Status,Hidden\nDuplicate,Open,A\nDuplicate,Open,B\nTitle,Open,C\nWrong,https://docs.example.org/' +
        'e'.repeat(32) +
        ',D\nEmpty,,Z',
      'Dashboard.html': page(
        '<p>View</p>' +
          make('2', 'Duplicate', ['Status'], ['Open']) +
          make('3', 'Title', [], []) +
          make(
            '4',
            'Wrong',
            ['Status'],
            [rowLink(rowFile('Wrong', 'f'.repeat(32)), 'Wrong')]
          ) +
          make('5', 'Empty', ['Status'], [''])
      ),
      ...Object.fromEntries(paths.map((p) => [p, page('Body')])),
    },
    (summary, fetch) => {
      for (const p of paths)
        assert.equal(fetch(p)!.parent_id, fetch('#unresolved-parents')!.id);
      assert.equal(
        summary.rowBodyDifferences.filter((d) => d.databasePath === csv).length,
        4
      );
    }
  );
});

test('keeps view ownership ahead of a weaker folder match when the first column is a relation', async () => {
  const db = 'a'.repeat(32),
    id = 'b'.repeat(32),
    rel = 'c'.repeat(32);
  const csv = csvFile('Jobs', db),
    real = rowFile('Task', id),
    other = rowFile('Related', rel),
    weak = rowFile('Jobs/Task', 'd'.repeat(32));
  const view = exportedTable(
    db,
    'Tasks',
    ['Related', 'Name'],
    [{ id, cells: [rowLink(other, 'Related'), rowLink(real, 'Task')] }]
  );
  for (const reverse of [false, true])
    await planZipRows(
      {
        [csv]: 'Name,Related\nTask,Related (' + other + ')',
        'View.html': page('<p>List</p>' + view),
        [other]: page('Related item'),
        [real]: page('Actual task'),
        [weak]: page('Unconfirmed'),
      },
      (summary, fetch) => {
        assert.equal(fetch(real)!.parent_id, fetch(csv)!.id);
        assert.equal(fetch(other)!.parent_id, summary.rootId);
        assert.equal(fetch(weak)!.parent_id, fetch('#unresolved-parents')!.id);
        // It is named, because its folder is the one of the database.
        assert.deepEqual(
          summary.rowBodyDifferences.map(({ path }) => path),
          [weak]
        );
      },
      reverse
    );
});

test('does not accept a relation suffix, an empty link, or unrelated external URLs as equal', async () => {
  const db = 'a'.repeat(32),
    rel = 'c'.repeat(32),
    csv = csvFile('Tasks', db);
  const file = rowFile('Link', rel);
  const rows = [
    ['Many', rowLink(file, 'B')],
    ['Empty', rowLink(file, '')],
    ['URL', '<a href="https://two.example/' + rel + '">Page</a>'],
  ].map((cells, i) => ({ cells, id: String(i + 1).repeat(32) }));
  await planZipRows(
    {
      [csv]:
        'Name,Relation,Hidden\nMany,"' +
        rowFile('First', 'd'.repeat(32)) +
        ', ' +
        file +
        '",1\nEmpty,,2\nURL,https://one.example/' +
        rel +
        ',3',
      'View.html': page(
        '<p>List</p>' + exportedTable(db, 'Tasks', ['Name', 'Relation'], rows)
      ),
      ...Object.fromEntries(
        rows.map((r) => [rowFile(r.cells[0]!, r.id), page('Body')])
      ),
    },
    (summary, fetch) => {
      for (const r of rows)
        assert.equal(
          fetch(rowFile(r.cells[0]!, r.id))!.parent_id,
          fetch('#unresolved-parents')!.id
        );
      assert.equal(summary.rowBodyDifferences.length, 3);
    }
  );
});

test('prefers a closer ID-less folder and stops at a database in mixed exports', async () => {
  const prefix = 'Top ' + '1'.repeat(32);
  const inner = exported(prefix + '/Inner', '2');
  const child = exported(prefix + '/Inner/Child', '3');
  const db = exported(prefix + '/Jobs', '4', 'csv').replace('.csv', '_all.csv');
  const loose = exported(prefix + '/Jobs/Other', '5');
  const matched = exported(prefix + '/Jobs/Task', '6');
  await planZipRows(
    {
      [prefix + '.html']: page('Top'),
      [inner]: page('Inner'),
      [child]: page('Child'),
      [db]: 'Name\nTask',
      [loose]: page('Loose'),
      [matched]: page('Task'),
    },
    (summary, fetch) => {
      assert.equal(fetch(child)!.parent_id, fetch(inner)!.id);
      assert.equal(
        fetch(loose)!.parent_id,
        fetch('#pages-without-row/' + db + '#')!.id
      );
      assert.equal(fetch(matched)!.parent_id, fetch(db)!.id);
      assert.equal(fetch(db)!.parent_id, fetch(prefix + '.html')!.id);
    }
  );
});

test('drops all inferred edges in a mixed folder and link cycle in either order', async () => {
  const a = exported('A', '1'),
    b = exported('B', '2'),
    x = exported('A/X', '3'),
    y = exported('B/Y', '4');
  for (const reverse of [false, true])
    await planZipRows(
      {
        [a]: page('A'),
        [b]: page('B'),
        [x]: page(childBlock('../' + b, '2')),
        [y]: page(childBlock('../' + a, '1')),
      },
      (summary, fetch) => {
        // Both links leave their own folder, so neither forms a parent and
        // the two folders keep their own pages.
        assert.equal(fetch(a)!.parent_id, summary.rootId);
        assert.equal(fetch(b)!.parent_id, summary.rootId);
        assert.equal(fetch(x)!.parent_id, fetch(a)!.id);
        assert.equal(fetch(y)!.parent_id, fetch(b)!.id);
      },
      reverse
    );
});

test('requires independent folder and link evidence for title-only views', async () => {
  const db = 'a'.repeat(32),
    csv = csvFile('Jobs', db);
  const names = ['Confirmed', 'Duplicate', 'Unlinked', 'Conflicting', 'Blank'];
  const paths = names.map((name, i) =>
    rowFile('Jobs/' + name, String(i + 1).repeat(32))
  );
  const rows = names.map((name, i) => ({
    id: String(i + 1).repeat(32),
    cells: [i === 2 ? name : rowLink(paths[i]!, name)],
  }));
  const view =
    exportedTable(db, 'List', ['Name'], rows.slice(0, 3)) +
    exportedTable(
      db,
      'Other',
      ['Name', 'Status'],
      rows
        .slice(3)
        .map((row, i) => ({ ...row, cells: [...row.cells, i ? '' : 'Old'] }))
    );
  for (const reverse of [false, true])
    await planZipRows(
      {
        [csv]:
          'Name,Status\nConfirmed,New\nDuplicate,One\nDuplicate,Two\nUnlinked,New\nConflicting,New\nBlank,New',
        'View.html': page('<p>List</p>' + view),
        ...Object.fromEntries(paths.map((p) => [p, page('Body')])),
      },
      (summary, fetch) => {
        assert.equal(fetch(paths[0]!)!.parent_id, fetch(csv)!.id);
        for (const path of paths.slice(1))
          assert.equal(
            fetch(path)!.parent_id,
            fetch('#unresolved-parents')!.id
          );
      },
      reverse
    );
});

test('matches exported line breaks without collapsing distinct strings', async () => {
  const db = 'a'.repeat(32),
    csv = csvFile('Jobs', db);
  const rows = ['Multi', 'Single'].map((name, i) => ({
    id: String(i + 1).repeat(32),
    cells: [name, 'first<br>second'],
  }));
  await planZipRows(
    {
      [csv]: 'Name,Notes,Hidden\nMulti,"first\nsecond",1\nSingle,firstsecond,2',
      'View.html': page(
        '<p>List</p>' + exportedTable(db, 'List', ['Name', 'Notes'], rows)
      ),
      ...Object.fromEntries(
        rows.map((r) => [rowFile(r.cells[0]!, r.id), page('Body')])
      ),
    },
    (summary, fetch) => {
      assert.equal(
        fetch(rowFile('Multi', rows[0]!.id))!.parent_id,
        fetch(csv)!.id
      );
      assert.equal(
        fetch(rowFile('Single', rows[1]!.id))!.parent_id,
        fetch('#unresolved-parents')!.id
      );
    }
  );
});

test('a harvested Notion parent places what the archive could not', async () => {
  const id = (digit: string) => digit.repeat(32);
  const file = (name: string, digit: string) => `${name} ${id(digit)}.html`;
  await planZipRows(
    {
      // Three pages in one folder each. Nothing links them, so the archive
      // can only put them under the import root.
      [`A/${file('Top', '1')}`]: page('top'),
      [`B/${file('Middle', '2')}`]: page('middle'),
      [`C/${file('Leaf', '3')}`]: page('leaf'),
    },
    (summary, fetch) => {
      const top = fetch(`A/${file('Top', '1')}`)!;
      const leaf = fetch(`C/${file('Leaf', '3')}`)!;
      const middle = fetch(`B/${file('Middle', '2')}`)!;
      assert.equal(middle.parent_id, top.id);
      // The chain Leaf -> missing -> Middle skips the container Notion
      // reported but the export does not hold.
      assert.equal(leaf.parent_id, middle.id);
      assert.equal(top.parent_id, summary.rootId);
      assert.equal(summary.notionApiParents, 2);
      assert.deepEqual(summary.unresolvedParents, []);
      assert.equal(fetch('#unresolved-parents'), undefined);
    },
    false,
    new Map<string, NotionParent>([
      [id('1'), { parent: null, kind: 'page' }],
      [id('2'), { parent: id('1'), kind: 'page' }],
      [id('3'), { parent: id('9'), kind: 'page' }],
      [id('9'), { parent: id('2'), kind: 'page' }],
    ])
  );
});

test('an ancestor the export left out gets a page to stand in for it', async () => {
  const id = (digit: string) => digit.repeat(32);
  const leaf = `Leaf ${id('3')}.html`;
  const absent = '#notion-absent-parent/' + id('2');
  await planZipRows(
    {
      [`Owner ${id('1')}.html`]: page('owner'),
      [leaf]: page('leaf'),
    },
    (summary, fetch, body) => {
      const owner = fetch(`Owner ${id('1')}.html`)!;
      const stand = fetch(absent)!;
      // Notion puts the leaf two levels down. Hoisting it straight to the
      // owner would lose a level the tree really has, so the level is made.
      assert.equal(stand.parent_id, owner.id);
      assert.equal(fetch(leaf)!.parent_id, stand.id);
      assert.equal(summary.notionStandInParents, 1);
      assert.match(JSON.stringify(stand.attrs), /Missing middle/);
      assert.match(body(stand), /notion\.so/);
      assert.equal(attributes(stand).metadata?.['notion.id'], id('2'));
      assert.deepEqual(summary.unresolvedParents, []);
    },
    false,
    new Map<string, NotionParent>([
      [id('1'), { parent: null, kind: 'page' }],
      [id('2'), { parent: id('1'), kind: 'page', title: 'Missing middle' }],
      [id('3'), { parent: id('2'), kind: 'page' }],
    ])
  );
});

test('a page Notion puts in a database lands where it can be seen', async () => {
  const id = (digit: string) => digit.repeat(32);
  const board = `Board ${id('2')}.html`;
  const stray = `Stray ${id('3')}.html`;
  await planZipRows(
    {
      [`Owner ${id('1')}.html`]: page('owner'),
      [board]: page('board'),
      [stray]: page('stray'),
    },
    (summary, fetch) => {
      const owner = fetch(`Owner ${id('1')}.html`)!;
      // Notion says the page belongs to the database, but a database shows
      // only its own rows and views, so the page would be on no screen
      // there. It goes to the nearest ancestor that can show it instead.
      assert.equal(fetch(stray)!.parent_id, owner.id);
      assert.equal(summary.notionApiHiddenParents, 1);
      assert.deepEqual(summary.unresolvedParents, []);
    },
    false,
    new Map<string, NotionParent>([
      [id('1'), { parent: null, kind: 'page' }],
      [id('2'), { parent: id('1'), kind: 'page' }],
      [id('3'), { parent: id('2'), kind: 'database' }],
    ])
  );
});

test('what Notion puts inside a row stays in that row and in its text', async () => {
  const id = (digit: string) => digit.repeat(32);
  const top = `Top ${id('1')}.html`;
  const jobs = `Top/Jobs ${id('2')}.csv`;
  const row = `Top/Jobs/Paint ${id('3')}.html`;
  // No folder here names an item, so the archive only leads up to Top.
  const parts = `Top/Unknown/Parts ${id('4')}.csv`;
  const flat = `Flat ${id('5')}.csv`;
  const linked = `Linked ${id('6')}.csv`;
  const note = `Note ${id('7')}.html`;
  // Its own block is on Top, whatever Notion answers later.
  const home = `Top/Home ${id('8')}.csv`;
  const homeBlock = id('8').replace(
    /^(.{8})(.{4})(.{4})(.{4})(.{12})$/,
    '$1-$2-$3-$4-$5'
  );
  await planZipRows(
    {
      [top]: page(
        `<div id="${homeBlock}" class="collection-content"><h4 class="collection-title">Home</h4><a href="${encodeURI(home)}"><code>Home</code></a></div>`
      ),
      [jobs]: 'Name,Status\nPaint,Open',
      [row]: page(
        `<h1>Paint</h1><p>Text</p><a href="${encodeURI('../../' + linked)}">Linked</a>`
      ),
      [parts]: 'Name,Size\nBrush,2',
      [flat]: 'Name,Size\nTin,3',
      [linked]: 'Name,Size\nRag,1',
      [note]: page('<p>note</p>'),
      [home]: 'Name,Size\nShelf,1',
    },
    (summary, fetch, body) => {
      const owner = fetch(row)!;
      assert.equal(attributes(owner).type, 'record');
      for (const path of [parts, flat, linked, note]) {
        const child = fetch(path)!;
        assert.equal(child.parent_id, owner.id, path);
        // A record shows its text and nothing else.
        assert(body(owner).includes(child.id));
      }
      assert.equal(fetch(home)!.parent_id, fetch(top)!.id);
      assert(!body(owner).includes(fetch(home)!.id));
      assert.equal(summary.rowChildrenShown, 3);
      assert.equal(summary.notionApiHiddenParents, 0);
      assert.deepEqual(summary.unresolvedParents, []);
    },
    false,
    new Map<string, NotionParent>([
      [id('1'), { parent: null, kind: 'page' }],
      [id('2'), { parent: id('1'), kind: 'page' }],
      [id('3'), { parent: id('2'), kind: 'database' }],
      ...['4', '5', '6', '7', '8'].map((digit): [string, NotionParent] => [
        id(digit),
        { parent: id('3'), kind: 'page' },
      ]),
    ])
  );
});

test('folded CSV databases keep a named missing workspace-level ancestor', async () => {
  const id = (digit: string) => digit.repeat(32);
  const database = `Missing ${id('1')}_Jobs ${id('2')}_all.csv`;
  const stand = '#notion-absent-parent/' + id('1');
  await planZipRows(
    { [database]: 'Name,Status\nTask,Open' },
    (summary, fetch) => {
      assert.equal(fetch(stand)!.parent_id, summary.rootId);
      assert.equal(fetch(database)!.parent_id, fetch(stand)!.id);
      assert.equal(summary.notionStandInParents, 1);
      assert.deepEqual(summary.unresolvedParents, []);
    },
    false,
    new Map<string, NotionParent>([
      [
        id('1'),
        { parent: null, kind: 'page', title: 'Missing', objectKind: 'page' },
      ],
      [id('2'), { parent: id('1'), kind: 'page' }],
    ])
  );
});

test('cyclic harvested relationships leave no unused stand-in pages', async () => {
  const id = (digit: string) => digit.repeat(32);
  const first = `First ${id('1')}.html`;
  const second = `Second ${id('2')}.html`;
  await planZipRows(
    { [first]: page('first'), [second]: page('second') },
    (summary, fetch) => {
      assert.equal(summary.notionStandInParents, 0);
      assert.equal(fetch('#notion-absent-parent/' + id('3')), undefined);
      assert.deepEqual(summary.unresolvedParents, [first, second]);
    },
    false,
    new Map<string, NotionParent>([
      [id('1'), { parent: id('3'), kind: 'page' }],
      [id('2'), { parent: id('1'), kind: 'page' }],
      [id('3'), { parent: id('2'), kind: 'page', title: 'Missing' }],
    ])
  );
});

test('separates confirmed top-level pages from unresolved parents in a flat ZIP', async () => {
  const top = exported('Top', '1');
  const unresolved = exported('Unresolved', '2');
  const child = exported('Child', '3');
  const missingParent = exported('Missing parent', '4');
  await planZipRows(
    {
      [top]: page('Top'),
      [unresolved]: page(childBlock(child, '3')),
      [child]: page('Keep this child'),
      [missingParent]: page('Parent was not exported'),
    },
    (summary, fetch, body) => {
      const review = fetch('#unresolved-parents')!;
      const unplaced = fetch(unresolved)!;
      assert.equal(review.parent_id, summary.rootId);
      assert.equal(fetch(top)!.parent_id, summary.rootId);
      assert.equal(unplaced.parent_id, review.id);
      assert.equal(fetch(missingParent)!.parent_id, review.id);
      assert.equal(fetch(child)!.parent_id, unplaced.id);
      assert(body(fetch(child)!).includes('Keep this child'));
      assert.deepEqual(summary.unresolvedParents, [missingParent, unresolved]);
      assert.equal(summary.pages, 4);
    },
    false,
    new Map<string, NotionParent>([
      ['1'.repeat(32), { parent: null, kind: 'page' }],
      ['4'.repeat(32), { parent: '5'.repeat(32), kind: 'page' }],
    ])
  );
});

test('a page with Notion properties is a row, so no link adopts it', async () => {
  const id = (digit: string) => digit.repeat(32);
  const file = (name: string, digit: string) => `${name} ${id(digit)}.html`;
  const rowPage = (title: string) =>
    `<header><h1 class=\"page-title\">${title}</h1>` +
    '<table class=\"properties\"><tr class=\"property-row property-row-text\">' +
    '<th>Name</th><td>value</td></tr></table></header>' +
    page('row body');
  await planZipRows(
    {
      [`Notes/${file('Note', '1')}`]: page(
        `<figure class=\"link-to-page\" id=\"${id('2')}\"><a href=\"${encodeURIComponent(
          `Notes/${file('Row', '2')}`
        )}\">Row</a></figure>`
      ),
      [`Notes/${file('Row', '2')}`]: rowPage('Row'),
    },
    (summary, fetch) => {
      const row = fetch(`Notes/${file('Row', '2')}`)!;
      // Without the properties table the link above would adopt it.
      assert.equal(row.parent_id, fetch('#unresolved-parents')!.id);
      assert(summary.unresolvedParents.includes(row.path));
      assert.equal(summary.unclaimedRowPages, 1);
    }
  );
});

test('pairing by title fills a unique row and leaves repeats apart', async () => {
  const db = 'a'.repeat(32);
  const csv = csvFile('Jobs', db);
  const names = ['Only', 'Twin', 'Twin'];
  const paths = names.map((name, i) =>
    rowFile('Jobs/' + name, String(i + 1).repeat(32))
  );
  // A view that names the rows but does not link them: the owning database
  // is known, the row is not, which is what a title may be asked to settle.
  const view = exportedTable(
    db,
    'List',
    ['Name'],
    names.map((name, i) => ({ id: String(i + 1).repeat(32), cells: [name] }))
  );
  const files = {
    [csv]: 'Name,Status\nOnly,New\nTwin,One\nTwin,Two',
    'View.html': page('<p>List</p>' + view),
    ...Object.fromEntries(paths.map((path) => [path, page('Body')])),
  };
  await planZipRows(files, (summary, fetch) => {
    for (const path of paths)
      assert.equal(fetch(path)!.parent_id, fetch('#unresolved-parents')!.id);
    assert.equal(summary.titlePairedRows, 0);
  });
  await planZipRows(
    files,
    (summary, fetch) => {
      assert.equal(fetch(paths[0]!)!.parent_id, fetch(csv)!.id);
      for (const path of paths.slice(1))
        assert.equal(fetch(path)!.parent_id, fetch('#unresolved-parents')!.id);
      assert.equal(summary.titlePairedRows, 1);
    },
    false,
    undefined,
    true
  );
});

function checkpointChildren(body: string) {
  const { blocks } = JSON.parse(body) as {
    blocks: Record<string, import('@colanode/core').Block>;
  };
  return (parentId: string) =>
    Object.values(blocks)
      .filter((block) => block.parentId === parentId)
      .sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0));
}

test('keeps nested two-column layouts and a child link in the original column', async () => {
  await planZipRows(
    {
      'Page.html': page(
        '<div class="column-list">' +
          '<div class="column"><h2>Left heading</h2>' +
          '<div class="column-list">' +
          '<div class="column"><p>Inner left</p></div>' +
          '<div class="column"><p>Inner right</p></div>' +
          '</div><p>Left body</p></div>' +
          '<div class="column"><p>Right <a href="Page/Child.html">child</a></p></div>' +
          '</div>'
      ),
      'Page/Child.html': page('<p>Child body</p>'),
    },
    (_summary, fetch, body) => {
      const source = fetch('Page.html')!;
      const child = fetch('Page/Child.html')!;
      const children = checkpointChildren(body(source));
      const [layout] = children(source.id);
      assert.equal(layout?.type, 'columnList');
      const outer = children(layout.id);
      assert.deepEqual(
        outer.map((block) => block.type),
        ['column', 'column']
      );
      const [heading, nested, tail] = children(outer[0]!.id);
      assert.equal(heading?.content?.[0]?.text, 'Left heading');
      assert.equal(nested?.type, 'columnList');
      assert.equal(tail?.content?.[0]?.text, 'Left body');
      const inner = children(nested.id);
      assert.deepEqual(
        inner.map((block) => block.type),
        ['column', 'column']
      );
      assert.deepEqual(
        inner.map((column) => children(column.id)[0]?.content?.[0]?.text),
        ['Inner left', 'Inner right']
      );
      const [right] = children(outer[1]!.id);
      assert.equal(right?.content?.[0]?.text, 'Right ');
      assert.equal(
        right.content?.[1]?.marks?.[0]?.attrs?.href,
        plannedHref(child.id)
      );
    }
  );
});

test('keeps three columns in source order', async () => {
  await planZipRows(
    {
      'Three.html': page(
        '<div data-type="column_list">' +
          '<div data-type="column"><p>First</p></div>' +
          '<div data-type="column"><p>Second</p></div>' +
          '<div data-type="column"><p>Third</p></div>' +
          '</div>'
      ),
    },
    (_summary, fetch, body) => {
      const source = fetch('Three.html')!;
      const children = checkpointChildren(body(source));
      const [layout] = children(source.id);
      assert.equal(layout?.type, 'columnList');
      const columns = children(layout.id);
      assert.deepEqual(
        columns.map((block) => block.type),
        ['column', 'column', 'column']
      );
      assert.deepEqual(
        columns.map((column) => children(column.id)[0]?.content?.[0]?.text),
        ['First', 'Second', 'Third']
      );
    }
  );
});

test('keeps the widths of columns', async () => {
  await planZipRows(
    {
      'Page.html': page(
        '<div class="column-list">' +
          '<div style="width:25%" class="column"><p>Narrow</p></div>' +
          '<div style="width:75%" class="column"><p>Wide</p></div>' +
          '</div>' +
          '<div class="column-list">' +
          '<div style="width:50%" class="column"><p>One</p></div>' +
          '<div style="width:50%" class="column"><p>Two</p></div>' +
          '</div>'
      ),
    },
    (summary, fetch, body) => {
      const source = fetch('Page.html')!;
      const children = checkpointChildren(body(source));
      assert.deepEqual(
        children(source.id).map((layout) =>
          children(layout.id).map((column) => column.attrs?.width)
        ),
        [
          [0.5, 1.5],
          [undefined, undefined],
        ]
      );
      assert.doesNotMatch(JSON.stringify(summary), /Custom column widths/);
    }
  );
});

test('an inline database keeps the ID the archive marks it with', async () => {
  const owner = '0d782403-3bcd-4f9a-9771-57a0dcd70205';
  await planZipRows(
    {
      'Notes.html': page(
        '<p>Why the studio keeps keys</p>' +
          '<div id="' +
          owner +
          '"><table class="collection-content">' +
          '<tr><th>Name</th><th>Status</th></tr>' +
          '<tr><td>Front door</td><td>Open</td></tr></table></div>'
      ),
    },
    (_summary, fetch) => {
      const page = fetch('Notes.html')!;
      // The page holds prose of its own, so the database is a node beside it
      // and its path carries no Notion ID.
      const database = fetch('Notes.html#inline-db-0')!;
      assert.equal(attributes(database).type, 'database');
      // Stored the way the rest of the plan spells a Notion ID.
      assert.equal(database.source_id, owner.replaceAll('-', ''));
      assert.equal(
        attributes(database).metadata?.['notion.id'],
        owner.replaceAll('-', '')
      );
      // The page it sits in is not a database and claims no source of its own.
      assert.equal(attributes(page).type, 'page');
      assert.equal(page.source_id, null);
    }
  );
});

test('uses harvested ownership before keeping a body in a linked table', async () => {
  const owner = 'a'.repeat(32);
  const view = 'b'.repeat(32);
  const book = 'c'.repeat(32);
  const bodyPath = rowFile('Dune', book);
  const csv = csvFile('Books', owner);
  await planZipRows(
    {
      [csv]:
        'Name,Status,Tags,Year\nDune,In stock,"Sci-fi, Classic",1965\nSolaris,Lent,,1961',
      [bodyPath]: page(
        '<table class="properties"><tr class="property-row-multi_select"><th>Tags</th><td>' +
          '<span class="selected-value">Sci-fi</span><span class="selected-value">Classic</span>' +
          '</td></tr></table><p>Original details</p>'
      ),
      'Shelf.html': page(
        '<p>Shelf</p>' +
          exportedTable(
            view,
            'Available',
            ['Name', 'Status', 'Tags'],
            [
              {
                id: book,
                cells: [
                  rowLink(bodyPath, 'Dune'),
                  'In stock',
                  '<span class="selected-value">Sci-fi</span><span class="selected-value">Classic</span>',
                ],
              },
            ]
          )
      ),
    },
    (summary, fetch, body) => {
      const original = fetch(bodyPath)!;
      const database = fetch(csv)!;
      assert.equal(summary.notionBoundRows, 1);
      assert.equal(summary.linkedDatabaseViews, 1);
      assert.equal(original.parent_id, database.id);
      assert(body(original).includes('Original details'));
      const databaseAttrs = attributes(database);
      assert.equal(databaseAttrs.type, 'database');
      assert.equal(
        Object.values(databaseAttrs.fields).find(
          (field) => field.name === 'Tags'
        )?.type,
        'multi_select'
      );
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
      const view = attributes(fetch('Shelf.html#inline-db-0#linked-view')!);
      assert.equal(view.type, 'database_view');
      assert.deepEqual(view.recordIds, [original.id]);
    },
    false,
    undefined,
    false,
    {
      format: 1,
      fetchedAt: '2026-01-01T00:00:00Z',
      missing: [],
      databases: {
        [owner]: {
          fields: {},
          rows: [
            {
              id: book,
              title: 'Dune',
              values: {
                Name: 'Dune',
                Status: 'In stock',
                Tags: 'Sci-fi, Classic',
                Year: '1965',
              },
            },
          ],
        },
      },
    }
  );
});

test('restores an embedded copy of a database as a view of it', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const solaris = 'c'.repeat(32);
  const databasePath = 'Books ' + owner + '.html';
  const dunePage = rowFile('Dune', dune);
  const solarisPage = rowFile('Solaris', solaris);
  const rows = [
    { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] },
    { id: solaris, cells: [rowLink(solarisPage, 'Solaris'), '1961'] },
  ];
  await planZipRows(
    {
      [csvFile('Books', owner)]: 'Name,Year\nDune,1965\nSolaris,1961',
      [databasePath]: page(
        exportedTable(owner, 'Books', ['Name', 'Year'], rows)
      ),
      'Shelf.html': page(
        '<p>What the studio is reading</p>' +
          exportedTable('d'.repeat(32), 'Shelf', ['Name', 'Year'], rows)
      ),
      [dunePage]: page('<p>Spice</p>'),
      [solarisPage]: page('<p>Ocean</p>'),
    },
    (summary, fetch, body) => {
      const database = fetch(databasePath)!;
      assert.equal(summary.linkedDatabaseViews, 1);
      // The copy on the page is no longer a database of its own, so the two
      // books are not written a second time.
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
      assert.equal(fetch('Shelf.html#inline-db-0#row-0'), undefined);
      assert.equal(fetch(dunePage)!.parent_id, database.id);
      assert.equal(fetch(solarisPage)!.parent_id, database.id);
      // The page shows that one database instead.
      const shelf = body(fetch('Shelf.html')!);
      assert(shelf.includes('"sourceDatabaseId":"' + database.id + '"'));
      assert(shelf.includes('What the studio is reading'));
      assert(!shelf.includes('Open original record'));
      assert(!summary.warnings.some((warning) => warning.includes('embedded')));
    }
  );
});

for (const projection of [
  'subset',
  'repeated row',
  'hidden column',
  'reordered rows',
  'different values',
] as const) {
  test(`keeps the exported rows and columns of an embedded table with a ${projection}`, async () => {
    const owner = 'a'.repeat(32);
    const dune = 'b'.repeat(32);
    const solaris = 'c'.repeat(32);
    const databasePath = 'Books ' + owner + '.html';
    const dunePage = rowFile('Dune', dune);
    const solarisPage = rowFile('Solaris', solaris);
    const columns =
      projection === 'hidden column' ? ['Name'] : ['Name', 'Year'];
    const duneRow = { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] };
    const solarisRow = {
      id: solaris,
      cells: [rowLink(solarisPage, 'Solaris'), '1961'],
    };
    const projectedRows =
      projection === 'subset'
        ? [duneRow]
        : projection === 'repeated row'
          ? [duneRow, duneRow]
          : projection === 'reordered rows'
            ? [solarisRow, duneRow]
            : projection === 'different values'
              ? [
                  { ...duneRow, cells: [rowLink(dunePage, 'Dune'), '2000'] },
                  solarisRow,
                ]
              : [duneRow, solarisRow].map((row) => ({
                  ...row,
                  cells: row.cells.slice(0, 1),
                }));
    await planZipRows(
      {
        [csvFile('Books', owner)]: 'Name,Year\nDune,1965\nSolaris,1961',
        [databasePath]: page(
          exportedTable(owner, 'Books', ['Name', 'Year'], [duneRow, solarisRow])
        ),
        'Shelf.html': page(
          '<p>What the studio is reading</p>' +
            exportedTable('d'.repeat(32), 'Shelf', columns, projectedRows)
        ),
        [dunePage]: page('<p>Spice</p>'),
        [solarisPage]: page('<p>Ocean</p>'),
      },
      (summary, fetch, body) => {
        const duneId = fetch(dunePage)!.id;
        const solarisId = fetch(solarisPage)!.id;
        if (
          projection === 'repeated row' ||
          projection === 'different values'
        ) {
          assert.equal(summary.linkedDatabaseViews, 1);
          assert.equal(summary.wholeDatabaseViews, 1);
          assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
          assert.equal(fetch('Shelf.html#inline-db-0#row-0'), undefined);
          assert(body(fetch('Shelf.html')!).includes(fetch(databasePath)!.id));
          if (projection === 'different values') {
            const attrs = attributes(fetch(dunePage)!);
            assert.equal(attrs.type, 'record');
            assert(
              Object.values(attrs.fields).some(({ value }) => value === '1965')
            );
          }
          assert.deepEqual(summary.linkedDatabaseDifferences, [
            {
              path: 'Shelf.html#inline-db-0',
              code:
                projection === 'different values'
                  ? 'linked-db-row-values'
                  : 'linked-db-row-coverage',
            },
          ]);
          return;
        }
        assert.equal(summary.linkedDatabaseViews, 1);
        assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
        const database = fetch(databasePath)!;
        const viewNode = fetch('Shelf.html#inline-db-0#linked-view')!;
        const view = attributes(viewNode);
        assert.equal(view.type, 'database_view');
        assert.equal(view.parentId, database.id);
        // The view exists for the block on Shelf.html, so it is marked and
        // stays out of the database's own tabs. The table view the database
        // owns is not marked.
        assert.equal(view.inline, true);
        assert.equal(
          attributes(fetch(databasePath + '#table-view')!).inline,
          undefined
        );
        const ids =
          projection === 'subset'
            ? [duneId]
            : projection === 'reordered rows'
              ? [solarisId, duneId]
              : [duneId, solarisId];
        assert.deepEqual(view.manualRowOrder, ids);
        assert.deepEqual(
          view.recordIds,
          projection === 'subset' ? ids : undefined
        );
        assert.deepEqual(
          Object.values(view.fields ?? {}).map((field) => field.display),
          [true, projection !== 'hidden column']
        );
        const shelf = body(fetch('Shelf.html')!);
        assert(shelf.includes('"sourceDatabaseId":"' + database.id + '"'));
        assert(shelf.includes('"sourceViewId":"' + viewNode.id + '"'));
        assert.equal(summary.linkedDatabaseDifferences?.length, 0);
      }
    );
  });
}

test('keeps the structure of a document nested far past the old limit', async () => {
  // Notion writes several HTML levels for each level the writer sees, so a
  // page a person would call deeply indented arrives much deeper than that.
  const depth = 120;
  let nested = '<p>bottom</p>';
  for (let level = 0; level < depth; level++)
    nested = '<ul><li>level ' + (depth - level) + nested + '</li></ul>';

  await planZipRows({ 'Deep.html': page(nested) }, (summary, fetch, body) => {
    const content = JSON.parse(body(fetch('Deep.html')!));
    const blocks = Object.values(content.blocks) as Array<{
      type: string;
      parentId?: string;
      id?: string;
    }>;

    // Every level is still a list, not a run of flattened paragraphs.
    assert.equal(
      blocks.filter((block) => block.type === 'bulletList').length,
      depth
    );
    assert.equal(
      blocks.filter((block) => block.type === 'listItem').length,
      depth
    );

    // And the innermost text is still there, at the bottom of the chain.
    assert.match(body(fetch('Deep.html')!), /bottom/);

    // The plan says how deep it had to go, so the bound can be judged.
    assert(summary.deepestNesting);
    assert.equal(summary.deepestNesting.path, 'Deep.html');
    assert(summary.deepestNesting.depth >= depth);
  });
});

test('retains other document plans when nesting exceeds the supported limit', async () => {
  const depth = 501;
  const nested =
    '<ul><li>level'.repeat(depth) +
    '<p>bottom</p>' +
    '</li></ul>'.repeat(depth);
  await planZipRows(
    {
      'Before.html': page('<p>before</p>'),
      'Deep.html': page(nested),
      'After.html': page('<p>after</p>'),
    },
    (summary, fetch, body) => {
      assert.equal(summary.pages, 3);
      assert.equal(summary.blockedDocuments, 1);
      assert.equal(summary.nestingFailures.length, 1);
      assert.equal(summary.nestingFailures[0]?.path, 'Deep.html');
      assert.match(summary.nestingFailures[0]!.message, /Deep\.html/);
      assert.match(body(fetch('Before.html')!), /before/);
      assert.match(body(fetch('After.html')!), /after/);
      assert.doesNotMatch(body(fetch('Deep.html')!), /bottom/);
    }
  );
});

test('keeps record bodies in ID-bearing folders beside an _all CSV', async () => {
  const database = 'Tasks aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const csv = database + '_all.csv';
  const html = database + '/Alpha bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.html';
  const markdown = database + '/Beta cccccccccccccccccccccccccccccccc.md';
  await planZipRows(
    {
      [csv]: 'Name,Status\nAlpha,Ready\nBeta,Done\n',
      [html]: page('<p>HTML record body</p>'),
      [markdown]: '# Beta\n\nMarkdown record body',
    },
    (summary, fetch, body) => {
      assert.equal(summary.records, 2);
      assert.equal(JSON.parse(fetch(html)!.attrs).type, 'record');
      assert.equal(JSON.parse(fetch(markdown)!.attrs).type, 'record');
      assert.equal(fetch(html)!.parent_id, fetch(csv)!.id);
      assert.equal(fetch(markdown)!.parent_id, fetch(csv)!.id);
      assert.match(body(fetch(html)!), /HTML record body/);
      assert.match(body(fetch(markdown)!), /Markdown record body/);
      assert.equal(summary.rowBodyDifferences.length, 0);
    }
  );
});

test('a node carries the Notion page it was made from, and what the import could not settle', async () => {
  const top = exported('Top', '1');
  const loose = exported('Nowhere/Adrift', '2');
  await planZipRows(
    {
      [top]: page('top'),
      [loose]: page('unmatched'),
    },
    (summary, fetch) => {
      // The identifier the archive path carries, and a way back to the page.
      assert.deepEqual(attributes(fetch(top)!).metadata, {
        'notion.id': '1'.repeat(32),
        'notion.url': 'https://www.notion.so/' + '1'.repeat(32),
      });

      // A page the import could not place says so, on the page itself.
      assert(summary.unresolvedParents.includes(loose));
      assert.deepEqual(attributes(fetch(loose)!).metadata, {
        'notion.id': '2'.repeat(32),
        'notion.url': 'https://www.notion.so/' + '2'.repeat(32),
        'import.reservation': 'parent-unresolved',
      });
      assert.equal(summary.reservedNodes, 1);

      // The pages the import made itself came from no Notion page.
      assert.equal(attributes(fetch('#root')!).metadata, undefined);
      assert.equal(
        attributes(fetch('#unresolved-parents')!).metadata,
        undefined
      );
    }
  );
});

test('a database and the view made for it are told apart by what they came from', async () => {
  const db = exported('Tasks', '3', 'csv');
  await planZipRows({ [db]: 'Name,State\nTask,Open' }, (_summary, fetch) => {
    assert.equal(
      attributes(fetch(db)!).metadata?.['notion.id'],
      '3'.repeat(32)
    );
    // The view is this application's own, not a page anyone exported.
    assert.equal(attributes(fetch(db + '#table-view')!).metadata, undefined);
    // A CSV-only row without a source identifier must remain unbound.
    assert.equal(attributes(fetch(db + '#row-0')!).metadata, undefined);
    const planned = fetch(db)!;
    const mutation = creation(planned, 'parentid');
    assert.equal(mutation.type, 'node.create');
    if (mutation.type === 'node.create') {
      const doc = new YDoc(mutation.data.data);
      assert.deepEqual(doc.getObject(), attributes(planned));
    }
  });
});

test('an exported database path takes precedence over an embedded owner marker', async () => {
  const path = exported('Tasks', '6');
  const marker = '7'.repeat(32);
  await planZipRows(
    {
      [path]: page(
        '<div id="' +
          marker +
          '"><table class="collection-content">' +
          '<tr><th>Name</th></tr><tr><td>Task</td></tr></table></div>'
      ),
    },
    (_summary, fetch) => {
      const database = fetch(path)!;
      assert.equal(attributes(database).type, 'database');
      assert.equal(database.source_id, marker);
      assert.equal(
        attributes(database).metadata?.['notion.id'],
        '6'.repeat(32)
      );
    }
  );
});

// A linked view shows one database. Where the archive says which database
// the rows are stored under, show that database rather than copying it,
// even when the rows themselves could not all be matched to a record.
const shelf = (columns: string[], rows: { id?: string; cells: string[] }[]) =>
  page(
    '<p>Reading</p>' + exportedTable('e'.repeat(32), 'Shelf', columns, rows)
  );

test('a refused table whose rows all trace is shown as those rows', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const solaris = 'c'.repeat(32);
  const lost = 'd'.repeat(32);
  const folder = 'Books ' + owner;
  const dunePage = folder + '/' + rowFile('Dune', dune);
  const solarisPage = folder + '/' + rowFile('Solaris', solaris);
  const lostPage = folder + '/' + rowFile('Lost', lost);
  await planZipRows(
    {
      [csvFile('Books', owner)]:
        'Name,Year\nDune,1965\nSolaris,1961\nLost,1972',
      [folder + '.html']: page(
        exportedTable(
          owner,
          'Books',
          ['Name', 'Year'],
          [
            { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] },
            { id: solaris, cells: [rowLink(solarisPage, 'Solaris'), '1961'] },
            { id: lost, cells: [rowLink(lostPage, 'Lost'), '1972'] },
          ]
        )
      ),
      // The strict reading refuses this table: one cell disagrees with the
      // source. Both rows still reach pages of that database, so the view
      // is shown as those two rows and not as the database whole.
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [
          { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] },
          { id: solaris, cells: [rowLink(solarisPage, 'Solaris'), '2025'] },
        ]
      ),
      [dunePage]: page('<p>Spice</p>'),
      [solarisPage]: page('<p>Ocean</p>'),
      [lostPage]: page('<p>Gone</p>'),
    },
    (summary, fetch) => {
      assert.equal(summary.wholeDatabaseViews, 0);
      assert.equal(summary.restoredViews, 1);
      assert.equal(
        summary.linkedDatabaseOwners![0]!.code,
        'linked-db-row-values'
      );
      const view = attributes(fetch('Shelf.html#inline-db-0#linked-view')!);
      assert.equal(view.type, 'database_view');
      assert(view.type === 'database_view');
      const duneRecord = fetch(dunePage)!;
      const solarisRecord = fetch(solarisPage)!;
      const lostRecord = fetch(lostPage)!;
      assert.deepEqual(view.recordIds, [duneRecord.id, solarisRecord.id]);
      assert(!view.recordIds!.includes(lostRecord.id));
    }
  );
});

test('a traced row body retained as a page leaves the source database view unrestricted', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const other = 'c'.repeat(32);
  const folder = 'Books ' + owner;
  const dunePage = folder + '/' + rowFile('Dune', dune);
  const otherPage = folder + '/' + rowFile('Other', other);
  await planZipRows(
    {
      [csvFile('Books', owner)]: 'Name,Year\nDune,1965\nOther,1972',
      [folder + '.html']: page(
        exportedTable(
          owner,
          'Books',
          ['Name', 'Year'],
          [
            { id: dune, cells: [rowLink(dunePage, 'Dune'), '2025'] },
            { id: other, cells: [rowLink(otherPage, 'Other'), '1972'] },
          ]
        )
      ),
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [{ id: dune, cells: [rowLink(dunePage, 'Dune'), '2025'] }]
      ),
      [dunePage]: page('<p>Spice</p>'),
      [otherPage]: page('<p>Other</p>'),
    },
    (summary, fetch, body) => {
      const database = fetch(folder + '.html')!;
      assert.equal(summary.databases, 1);
      assert.equal(summary.records, 2);
      assert.equal(summary.wholeDatabaseViews, 1);
      assert.equal(summary.restoredViews, 0);
      assert.equal(fetch('Shelf.html#inline-db-0#linked-view'), undefined);
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
      assert(body(fetch('Shelf.html')!).includes(database.id));
      assert.equal(attributes(fetch(dunePage)!).type, 'page');
      assert(body(fetch(dunePage)!).includes('Spice'));
      assert.equal(fetch(otherPage)!.parent_id, database.id);
      assert(
        summary.rowBodyDifferences.some(
          (difference) =>
            difference.path === dunePage &&
            difference.code === 'row-body-csv-row-unconfirmed'
        )
      );
    }
  );
});

test('a repeated record reference leaves the source database view unrestricted', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const other = 'c'.repeat(32);
  const folder = 'Books ' + owner;
  const dunePage = folder + '/' + rowFile('Dune', dune);
  const otherPage = folder + '/' + rowFile('Other', other);
  const duneRow = { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] };
  await planZipRows(
    {
      [csvFile('Books', owner)]: 'Name,Year\nDune,1965\nOther,1972',
      [folder + '.html']: page(
        exportedTable(
          owner,
          'Books',
          ['Name', 'Year'],
          [duneRow, { id: other, cells: [rowLink(otherPage, 'Other'), '1972'] }]
        )
      ),
      'Shelf.html': shelf(['Name', 'Year'], [duneRow, duneRow]),
      [dunePage]: page('<p>Spice</p>'),
      [otherPage]: page('<p>Other</p>'),
    },
    (summary, fetch, body) => {
      const database = fetch(folder + '.html')!;
      assert.equal(summary.databases, 1);
      assert.equal(summary.records, 2);
      assert.equal(summary.wholeDatabaseViews, 1);
      assert.equal(summary.restoredViews, 0);
      assert.equal(fetch('Shelf.html#inline-db-0#linked-view'), undefined);
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
      assert(body(fetch('Shelf.html')!).includes(database.id));
      assert.equal(fetch(dunePage)!.parent_id, database.id);
      assert.equal(fetch(otherPage)!.parent_id, database.id);
    }
  );
});

test('fallback projections stop restricting rows at the 1000-row export limit', async () => {
  const owner = 'a'.repeat(32);
  const folder = 'Books ' + owner;
  const rows = Array.from({ length: 1001 }, (_, index) => {
    const name = 'Book ' + index;
    const id = (index + 1).toString(16).padStart(32, '0');
    const path = folder + '/' + rowFile(name, id);
    return { path, name, id, cells: [rowLink(path, name), String(index)] };
  });
  const subset = (count: number) =>
    rows
      .slice(0, count)
      .map((row, index) =>
        index === 0 ? { ...row, cells: [row.cells[0]!, '2025'] } : row
      );
  const files = {
    [csvFile('Books', owner)]:
      'Name,Year\n' +
      rows.map((row, index) => row.name + ',' + index).join('\n'),
    [folder + '.html']: page(
      exportedTable(owner, 'Books', ['Name', 'Year'], rows)
    ),
    'Shelf 999.html': page(
      '<p>Reading</p>' +
        exportedTable(
          'e'.repeat(32),
          'Shelf 999',
          ['Name', 'Year'],
          subset(999)
        )
    ),
    'Shelf 1000.html': page(
      '<p>Reading</p>' +
        exportedTable(
          'f'.repeat(32),
          'Shelf 1000',
          ['Name', 'Year'],
          subset(1000)
        )
    ),
    ...Object.fromEntries(rows.map((row) => [row.path, page('<p>Body</p>')])),
  };
  await planZipRows(
    files,
    (summary, fetch, body) => {
      const database = fetch(folder + '.html')!;
      assert.equal(summary.databases, 1);
      assert.equal(summary.records, 1001);
      assert.equal(summary.restoredViews, 1);
      assert.equal(summary.wholeDatabaseViews, 1);
      const below = attributes(
        fetch('Shelf 999.html#inline-db-0#linked-view')!
      );
      assert(below.type === 'database_view');
      assert.equal(below.parentId, database.id);
      assert.deepEqual(
        below.recordIds,
        rows.slice(0, 999).map((row) => fetch(row.path)!.id)
      );
      assert.equal(fetch('Shelf 1000.html#inline-db-0#linked-view'), undefined);
      assert(body(fetch('Shelf 1000.html')!).includes(database.id));
    },
    false,
    undefined,
    false,
    undefined,
    { maxEntries: 1100, maxExpandedBytes: 8 * 1024 ** 2 }
  );
});

test('rows that cannot all be matched still show the database they are stored under', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const solaris = 'c'.repeat(32);
  const lost = 'd'.repeat(32);
  const folder = 'Books ' + owner;
  const dunePage = folder + '/' + rowFile('Dune', dune);
  const solarisPage = folder + '/' + rowFile('Solaris', solaris);
  const rows = [
    { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] },
    { id: solaris, cells: [rowLink(solarisPage, 'Solaris'), '1961'] },
    {
      id: lost,
      cells: [rowLink(folder + '/' + rowFile('Lost', lost), 'Lost'), '1972'],
    },
  ];
  await planZipRows(
    {
      [csvFile('Books', owner)]:
        'Name,Year\nDune,1965\nSolaris,1961\nLost,1972',
      [folder + '.html']: page(
        exportedTable(owner, 'Books', ['Name', 'Year'], rows)
      ),
      'Shelf.html': shelf(['Name', 'Year'], rows),
      [dunePage]: page('<p>Spice</p>'),
      [solarisPage]: page('<p>Ocean</p>'),
    },
    (summary, fetch, body) => {
      assert.equal(summary.wholeDatabaseViews, 1);
      assert.equal(summary.linkedDatabaseViews, 1);
      // The table is shown, not duplicated.
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
      assert.equal(fetch('Shelf.html#inline-db-0#row-0'), undefined);
      const database =
        fetch(folder + '.html') ?? fetch(csvFile('Books', owner))!;
      assert(body(fetch('Shelf.html')!).includes(database.id));
      assert.deepEqual(summary.linkedDatabaseOwners, [
        {
          path: 'Shelf.html#inline-db-0',
          outcome: 'database',
          databasePath: folder + '.html',
          match: 'exact',
          rows: 3,
          traced: 3,
          resolved: 3,
          // The strict reading objected; the view is shown all the same.
          code: 'linked-db-row-owners',
        },
      ]);
    }
  );
});

test('a standalone linked view points to the original database even without paired row bodies', async () => {
  const owner = 'a'.repeat(32);
  const databasePath = csvFile('Books', owner);
  await planZipRows(
    {
      [databasePath]: 'Name,Year\nDune,1965\nSolaris,1961',
      'Shelf.html': page(
        exportedTable(
          owner,
          'Shelf',
          ['Name', 'Year'],
          [{ cells: ['Dune', '1965'] }]
        )
      ),
    },
    (summary, fetch, body) => {
      assert.equal(summary.databases, 1);
      assert.equal(summary.wholeDatabaseViews, 1);
      assert.equal(attributes(fetch('Shelf.html')!).type, 'page');
      assert(body(fetch('Shelf.html')!).includes(fetch(databasePath)!.id));
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
      assert.equal(fetch('Shelf.html#inline-db-0#row-0'), undefined);
    }
  );
});

test('restores an exported linked table as a database when its source is absent', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  await planZipRows(
    {
      'Shelf.html': page(
        '<p>Reading</p>' +
          exportedTable(
            owner,
            'Books',
            ['Name', 'Year'],
            [
              {
                id: dune,
                cells: [
                  rowLink(
                    'Books ' + owner + '/' + rowFile('Dune', dune),
                    'Dune'
                  ),
                  '1965',
                ],
              },
            ]
          )
      ),
    },
    (summary, fetch, body) => {
      const database = fetch('Shelf.html#inline-db-0')!;
      assert.equal(summary.databases, 1);
      assert.equal(summary.linkedDatabaseViews, 0);
      assert.equal(attributes(database).type, 'database');
      assert.ok(fetch('Shelf.html#inline-db-0#row-0'));
      assert(body(fetch('Shelf.html')!).includes(database.id));
    }
  );
});

test('a linked row with an absent body still points to its existing _all CSV database', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const databasePath = 'Books ' + owner + '_all.csv';
  const target = 'Books ' + owner + '/' + rowFile('Dune', dune);
  await planZipRows(
    {
      [databasePath]: 'Name,Year\nDune,1965',
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [{ id: dune, cells: [rowLink(target, 'Dune'), '1965'] }]
      ),
    },
    (summary, fetch, body) => {
      assert.equal(summary.databases, 1);
      assert.equal(summary.linkedDatabaseViews, 1);
      assert(body(fetch('Shelf.html')!).includes(fetch(databasePath)!.id));
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
    }
  );
});

test('an API-identified source database is reused even if the export has no row bodies or hrefs', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const databasePath = csvFile('Books', owner);
  await planZipRows(
    {
      [databasePath]: 'Name,Year\nDune,1965',
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [{ id: dune, cells: ['Dune', '1965'] }]
      ),
    },
    (summary, fetch, body) => {
      assert.equal(summary.databases, 1);
      assert.equal(summary.linkedDatabaseViews, 1);
      assert(body(fetch('Shelf.html')!).includes(fetch(databasePath)!.id));
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
    },
    false,
    undefined,
    false,
    {
      format: 1,
      fetchedAt: '2026-12-20T00:00:00Z',
      missing: [],
      databases: {
        [owner]: {
          fields: { Name: { type: 'title' } },
          rows: [{ id: dune, title: 'Dune', values: { Name: 'Dune' } }],
        },
      },
    }
  );
});

test('a linked view does not adopt an unmatched body from a CSV-only source database', async () => {
  const owner = 'a'.repeat(32),
    row = 'b'.repeat(32);
  const csv = csvFile('Books', owner);
  const bodyPath = 'Books ' + owner + '/' + rowFile('Dune', row);
  await planZipRows(
    {
      [csv]: 'Name,Year\nDune,1965\nDune,1965',
      [bodyPath]: page('<p>Original notes</p>'),
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [{ id: row, cells: [rowLink(bodyPath, 'Dune'), '1965'] }]
      ),
    },
    (summary, fetch, body) => {
      assert.equal(summary.databases, 1);
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
      assert(body(fetch('Shelf.html')!).includes(fetch(csv)!.id));
      assert(body(fetch(bodyPath)!).includes('Original notes'));
    }
  );
});

test('a row ID and folded archive path identify a database despite a remote row URL', async () => {
  const owner = 'a'.repeat(32),
    row = 'b'.repeat(32);
  const csv = csvFile('Other/Books', owner);
  const bodyPath = 'Books ' + owner + '_' + rowFile('Dune', row);
  await planZipRows(
    {
      [csv]: 'Name,Year\nDune,1965\nDune,1965',
      [bodyPath]: page('<p>Original notes</p>'),
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [
          {
            id: row,
            cells: [
              '<a href="https://app.notion.com/p/' + row + '">Dune</a>',
              '1965',
            ],
          },
        ]
      ),
    },
    (summary, fetch, body) => {
      assert.equal(summary.databases, 1);
      assert(body(fetch('Shelf.html')!).includes(fetch(csv)!.id));
    }
  );
});

test('a folded source database ID is not shadowed by an outer folder database ID', async () => {
  const owner = 'a'.repeat(32);
  const outer = 'c'.repeat(32);
  const row = 'b'.repeat(32);
  const csv = csvFile('Other/Books', owner);
  const outerCsv = csvFile('Outer', outer);
  const path =
    'Outer ' + outer + '/Books ' + owner + '_' + rowFile('Dune', row);
  await planZipRows(
    {
      [csv]: 'Name,Year\nDune,1965\nDune,1965',
      [outerCsv]: 'Name,Year\nOther,2000',
      [path]: page('<p>Original notes</p>'),
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [{ id: row, cells: [rowLink(path, 'Dune'), '1965'] }]
      ),
    },
    (summary, fetch, body) => {
      assert.equal(summary.databases, 2);
      assert(body(fetch('Shelf.html')!).includes(fetch(csv)!.id));
      assert(!body(fetch('Shelf.html')!).includes(fetch(outerCsv)!.id));
    }
  );
});

test('a table with a possible existing source and no ownership evidence stays a table', async () => {
  const csv = csvFile('Books', 'a'.repeat(32));
  for (const rows of [
    [],
    [{ id: 'b'.repeat(32), cells: ['Dune', '1965'] }],
    [
      {
        id: 'b'.repeat(32),
        cells: [
          '<a href="https://app.notion.com/p/' + 'b'.repeat(32) + '">Dune</a>',
          '1965',
        ],
      },
    ],
    [
      {
        id: 'b'.repeat(32),
        cells: ['<a href="https://example.com/books">Dune</a>', '1965'],
      },
    ],
  ]) {
    await planZipRows(
      {
        [csv]: 'Name,Year\nDune,1965',
        'Shelf.html': shelf(['Name', 'Year'], rows),
      },
      (summary, fetch) => {
        assert.equal(summary.databases, 1);
        assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
        assert.equal(summary.linkedDatabaseOwners![0]!.outcome, 'ambiguous');
      }
    );
  }
});

test('an embedded database without rows is a view only of a database its ID proves', async () => {
  const books = 'a'.repeat(32);
  const files = (block: string) => ({
    [csvFile('Books', books)]: 'Name,Year\nDune,1965',
    [csvFile('Films', 'c'.repeat(32))]: 'Name,Year,Studio\nMetropolis,1927,Ufa',
    'Shelf.html': page(
      '<p>Shelf</p>' + exportedTable(block, 'Unread', ['Name', 'Year'], [])
    ),
  });
  // The same columns only suggest a source, so both are named.
  await planZipRows(files('d'.repeat(32)), (summary, fetch) => {
    assert.equal(summary.databases, 2);
    assert.equal(summary.linkedDatabaseViews, 0);
    assert.deepEqual(summary.emptyDatabaseViews, [
      {
        path: 'Shelf.html',
        page: 'Shelf',
        name: 'Unread',
        candidates: [
          { path: csvFile('Books', books), name: 'Books' },
          { path: csvFile('Films', 'c'.repeat(32)), name: 'Films' },
        ],
      },
    ]);
    assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
    const listed = planDifferences(summary).find(
      ({ code }) => code === 'linked-db-empty-unresolved'
    )!;
    assert.equal(listed.setting, 'Unread');
    assert(
      listed.message!.includes('Books (') && listed.message!.includes('Films (')
    );
  });
  await planZipRows(files(books), (summary, fetch, body) => {
    assert.equal(summary.databases, 2);
    assert.equal(summary.linkedDatabaseViews, 1);
    assert.equal(summary.emptyDatabaseViews, undefined);
    assert(
      body(fetch('Shelf.html')!).includes(fetch(csvFile('Books', books))!.id)
    );
  });
  // Notion has a database with the block's own ID: it is that one, and empty.
  await planZipRows(
    files('d'.repeat(32)),
    (summary, fetch, body) => {
      assert.equal(summary.databases, 3);
      assert.equal(summary.emptyDatabaseViews, undefined);
      const empty = fetch('Shelf.html#inline-db-0')!;
      assert.equal(attributes(empty).type, 'database');
      assert(body(fetch('Shelf.html')!).includes(empty.id));
    },
    false,
    new Map<string, NotionParent>([
      ['d'.repeat(32), { parent: null, kind: 'page', objectKind: 'database' }],
    ])
  );
});

test('a known missing source is restored even when an unrelated CSV has identical columns', async () => {
  const owner = 'a'.repeat(32);
  const row = 'b'.repeat(32);
  const unrelated = csvFile('Another database', 'c'.repeat(32));
  for (const api of [true, false]) {
    await planZipRows(
      {
        [unrelated]: 'Name,Year\nOther,2000',
        'Shelf.html': shelf(
          ['Name', 'Year'],
          [
            {
              id: row,
              cells: [
                api
                  ? 'Dune'
                  : rowLink(
                      'Books ' + owner + '/' + rowFile('Dune', row),
                      'Dune'
                    ),
                '1965',
              ],
            },
          ]
        ),
      },
      (summary, fetch, body) => {
        assert.equal(summary.databases, 2);
        const restored = fetch('Shelf.html#inline-db-0')!;
        assert.equal(attributes(restored).type, 'database');
        assert(body(fetch('Shelf.html')!).includes(restored.id));
        assert(!body(fetch('Shelf.html')!).includes(fetch(unrelated)!.id));
      },
      false,
      api ? new Map([[row, { parent: owner, kind: 'database' }]]) : undefined
    );
  }
});

test('an HTML-only database is restored before its linked views in either entry order', async () => {
  const owner = 'a'.repeat(32),
    row = 'b'.repeat(32);
  const source = rowFile('Books', owner);
  const bodyPath = 'Books ' + owner + '/' + rowFile('Dune', row);
  for (const reverse of [false, true]) {
    await planZipRows(
      {
        'Shelf.html': shelf(
          ['Name', 'Year'],
          [{ id: row, cells: [rowLink(bodyPath, 'Dune'), '2025'] }]
        ),
        [source]: page(
          exportedTable(
            owner,
            'Books',
            ['Name', 'Year'],
            [{ id: row, cells: [rowLink(bodyPath, 'Dune'), '1965'] }]
          )
        ),
        [bodyPath]: page('<p>Original notes</p>'),
      },
      (summary, fetch, body) => {
        assert.equal(summary.databases, 1);
        assert.equal(attributes(fetch(source)!).type, 'database');
        assert(body(fetch('Shelf.html')!).includes(fetch(source)!.id));
      },
      reverse
    );
  }
});

test('a table whose rows are stored under two databases is kept as it is', async () => {
  const books = 'a'.repeat(32);
  const films = 'f'.repeat(32);
  const dune = 'b'.repeat(32);
  const solaris = 'c'.repeat(32);
  const bookFolder = 'Books ' + books;
  const filmFolder = 'Films ' + films;
  const dunePage = bookFolder + '/' + rowFile('Dune', dune);
  const solarisPage = filmFolder + '/' + rowFile('Solaris', solaris);
  await planZipRows(
    {
      [csvFile('Books', books)]: 'Name,Year\nDune,1965',
      [csvFile('Films', films)]: 'Name,Year\nSolaris,1961',
      [bookFolder + '.html']: page(
        exportedTable(
          books,
          'Books',
          ['Name', 'Year'],
          [{ id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] }]
        )
      ),
      [filmFolder + '.html']: page(
        exportedTable(
          films,
          'Films',
          ['Name', 'Year'],
          [{ id: solaris, cells: [rowLink(solarisPage, 'Solaris'), '1961'] }]
        )
      ),
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [
          { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] },
          { id: solaris, cells: [rowLink(solarisPage, 'Solaris'), '1961'] },
        ]
      ),
      [dunePage]: page('<p>Spice</p>'),
      [solarisPage]: page('<p>Ocean</p>'),
    },
    (summary, fetch, body) => {
      assert.equal(summary.wholeDatabaseViews, 0);
      // An ambiguous ownership claim cannot create another database.
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
      const shelfBody = body(fetch('Shelf.html')!);
      assert(shelfBody.includes('Dune') && shelfBody.includes('Solaris'));
      assert(!shelfBody.includes('sourceDatabaseId'));
      const owners = summary.linkedDatabaseOwners!;
      assert.equal(owners.length, 1);
      assert.equal(owners[0]!.outcome, 'spread');
      assert.equal(owners[0]!.traced, 2);
    }
  );
});

test('the database is chosen by where the rows sit, not by its name', async () => {
  const mine = 'a'.repeat(32);
  const theirs = 'f'.repeat(32);
  const dune = 'b'.repeat(32);
  const other = 'c'.repeat(32);
  const myFolder = 'Studio/Books ' + mine;
  const theirFolder = 'Guest/Books ' + theirs;
  const dunePage = myFolder + '/' + rowFile('Dune', dune);
  const otherPage = theirFolder + '/' + rowFile('Dune', other);
  const rows = [{ id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] }];
  await planZipRows(
    {
      [csvFile('Studio/Books', mine)]: 'Name,Year\nDune,1965',
      [csvFile('Guest/Books', theirs)]: 'Name,Year\nDune,1965',
      [myFolder + '.html']: page(
        exportedTable(mine, 'Books', ['Name', 'Year'], rows)
      ),
      [theirFolder + '.html']: page(
        exportedTable(
          theirs,
          'Books',
          ['Name', 'Year'],
          [{ id: other, cells: [rowLink(otherPage, 'Dune'), '1965'] }]
        )
      ),
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [{ id: dune, cells: [rowLink(dunePage, 'Dune'), '2025'] }]
      ),
      [dunePage]: page('<p>Spice</p>'),
      [otherPage]: page('<p>Elsewhere</p>'),
    },
    (summary, fetch, body) => {
      // The row was traced, so the table is shown as that row rather than
      // as the database whole. Which database it belongs to is the point.
      assert.equal(summary.wholeDatabaseViews, 0);
      assert.equal(summary.restoredViews, 1);
      const mineDb =
        fetch(myFolder + '.html') ?? fetch(csvFile('Studio/Books', mine))!;
      const theirsDb =
        fetch(theirFolder + '.html') ?? fetch(csvFile('Guest/Books', theirs))!;
      const view = attributes(fetch('Shelf.html#inline-db-0#linked-view')!);
      assert.equal(view.type === 'database_view' && view.parentId, mineDb.id);
      const shown = body(fetch('Shelf.html')!);
      assert(!shown.includes(theirsDb.id));
    }
  );
});

test('a link in another column does not change which database is shown', async () => {
  const books = 'a'.repeat(32);
  const films = 'f'.repeat(32);
  const dune = 'b'.repeat(32);
  const solaris = 'c'.repeat(32);
  const bookFolder = 'Books ' + books;
  const filmFolder = 'Films ' + films;
  const dunePage = bookFolder + '/' + rowFile('Dune', dune);
  const solarisPage = filmFolder + '/' + rowFile('Solaris', solaris);
  await planZipRows(
    {
      [csvFile('Books', books)]: 'Name,Adapted\nDune,Solaris',
      [csvFile('Films', films)]: 'Name,Year\nSolaris,1961',
      [bookFolder + '.html']: page(
        exportedTable(
          books,
          'Books',
          ['Name', 'Adapted'],
          [
            {
              id: dune,
              cells: [
                rowLink(dunePage, 'Dune'),
                rowLink(solarisPage, 'Solaris'),
              ],
            },
          ]
        )
      ),
      [filmFolder + '.html']: page(
        exportedTable(
          films,
          'Films',
          ['Name', 'Year'],
          [{ id: solaris, cells: [rowLink(solarisPage, 'Solaris'), '1961'] }]
        )
      ),
      'Shelf.html': shelf(
        ['Name', 'Adapted', 'Extra'],
        [
          {
            id: dune,
            cells: [
              rowLink(dunePage, 'Dune'),
              rowLink(solarisPage, 'Solaris'),
              'Extra',
            ],
          },
        ]
      ),
      [dunePage]: page('<p>Spice</p>'),
      [solarisPage]: page('<p>Ocean</p>'),
    },
    (summary) => {
      const owners = summary.linkedDatabaseOwners!;
      assert.equal(owners.length, 1);
      // Only the row's own body link decides the owner.
      assert.equal(owners[0]!.outcome, 'database');
      assert.equal(owners[0]!.traced, 1);
    }
  );
});

const books = (owner: string, rows: { id?: string; cells: string[] }[]) =>
  page(exportedTable(owner, 'Books', ['Name', 'Year'], rows));

test('a table with both an existing database row and an unrelated body is held back', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const mine = 'c'.repeat(32);
  const folder = 'Books ' + owner;
  const dunePage = folder + '/' + rowFile('Dune', dune);
  const minePage = rowFile('Mine', mine);
  await planZipRows(
    {
      [csvFile('Books', owner)]: 'Name,Year\nDune,1965',
      [folder + '.html']: books(owner, [
        { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] },
      ]),
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [
          { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] },
          { id: mine, cells: [rowLink(minePage, 'Mine'), '1999'] },
        ]
      ),
      [dunePage]: page('<p>Spice</p>'),
      [minePage]: page('<p>Only here</p>'),
    },
    (summary, fetch, body) => {
      assert.equal(summary.wholeDatabaseViews, 0);
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
      assert.equal(summary.linkedDatabaseOwners![0]!.outcome, 'conflict');
      assert(body(fetch(minePage)!).includes('Only here'));
      assert(body(fetch('Shelf.html')!).includes('Mine'));
    }
  );
});

test('a row that names one page while its cell links to another is held back', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const elsewhere = 'c'.repeat(32);
  const folder = 'Books ' + owner;
  const dunePage = folder + '/' + rowFile('Dune', dune);
  await planZipRows(
    {
      [csvFile('Books', owner)]: 'Name,Year\nDune,1965',
      [folder + '.html']: books(owner, [
        { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] },
      ]),
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [{ id: elsewhere, cells: [rowLink(dunePage, 'Dune'), '1965'] }]
      ),
      [dunePage]: page('<p>Spice</p>'),
    },
    (summary, fetch, body) => {
      assert.equal(summary.wholeDatabaseViews, 0);
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
      assert(body(fetch('Shelf.html')!).includes('Dune'));
      assert(!body(fetch('Shelf.html')!).includes('sourceDatabaseId'));
      assert.equal(summary.linkedDatabaseOwners![0]!.outcome, 'conflict');
    }
  );
});

test('a first column that only relates to another page is not the row itself', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const folder = 'Books ' + owner;
  const dunePage = folder + '/' + rowFile('Dune', dune);
  await planZipRows(
    {
      [csvFile('Books', owner)]: 'Name,Year\nDune,1965',
      [folder + '.html']: books(owner, [
        { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] },
      ]),
      'Shelf.html': page(
        '<p>Reading</p>' +
          exportedTable(
            'e'.repeat(32),
            'Shelf',
            ['Related', 'Notes'],
            [{ cells: [rowLink(dunePage, 'Dune'), 'to read'] }]
          )
      ),
      [dunePage]: page('<p>Spice</p>'),
    },
    (summary, fetch) => {
      assert.equal(summary.wholeDatabaseViews, 0);
      assert(fetch('Shelf.html#inline-db-0'));
      const owners = summary.linkedDatabaseOwners!;
      assert.equal(owners[0]!.outcome, 'untraced');
      assert.equal(owners[0]!.traced, 0);
    }
  );
});

test('a value only the exported table carried is reported, not kept as a copy', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const folder = 'Books ' + owner;
  const dunePage = folder + '/' + rowFile('Dune', dune);
  await planZipRows(
    {
      [csvFile('Books', owner)]: 'Name,Year\nDune,1965',
      [folder + '.html']: books(owner, [
        { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] },
      ]),
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [{ id: dune, cells: [rowLink(dunePage, 'Dune'), '2025'] }]
      ),
      [dunePage]: page('<p>Spice</p>'),
    },
    (summary, fetch) => {
      // The view is shown as a view. The value the table alone held is
      // named in the report so it can be put back later.
      assert.equal(summary.wholeDatabaseViews, 0);
      assert.equal(summary.restoredViews, 1);
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
      assert.equal(
        summary.linkedDatabaseOwners![0]!.code,
        'linked-db-row-values'
      );
      assert.deepEqual(summary.linkedDatabaseDifferences, [
        { path: 'Shelf.html#inline-db-0', code: 'linked-db-row-values' },
      ]);
    }
  );
});

test('a folder Notion shortened still names the database when only one can own it', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const dunePage = 'Books/' + rowFile('Dune', dune);
  await planZipRows(
    {
      [csvFile('Books', owner)]: 'Name,Year\nDune,1965',
      ['Books ' + owner + '.html']: books(owner, [
        { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] },
      ]),
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [{ id: dune, cells: [rowLink(dunePage, 'Dune'), '2025'] }]
      ),
      [dunePage]: page('<p>Spice</p>'),
    },
    (summary) => {
      assert.equal(summary.wholeDatabaseViews, 0);
      assert.equal(summary.restoredViews, 1);
      const owners = summary.linkedDatabaseOwners!;
      assert.equal(owners[0]!.outcome, 'database');
      assert.equal(owners[0]!.match, 'shortened');
    }
  );
});

test('a folder named with digits of an ID belongs to that page', async () => {
  const first = 'Plan 1111' + 'c'.repeat(24) + '2222.html';
  const second = 'Plan 3333' + 'd'.repeat(24) + '4444.html';
  const child = 'Plan 3333-4444/' + rowFile('Notes', 'e'.repeat(32));
  await planZipRows(
    {
      [first]: page('<p>one</p>'),
      [second]: page('<p>two</p>'),
      [child]: page('<p>notes</p>'),
    },
    (summary, fetch) => {
      assert.equal(fetch(child)!.parent_id, fetch(second)!.id);
      assert(!summary.unresolvedParents.includes(child));
    }
  );
});

test('a shortened folder two databases could own is held back', async () => {
  const owner = 'a'.repeat(32);
  const rival = 'f'.repeat(32);
  const dune = 'b'.repeat(32);
  const dunePage = 'Books/' + rowFile('Dune', dune);
  await planZipRows(
    {
      [csvFile('Books', owner)]: 'Name,Year\nDune,1965',
      [csvFile('Books', rival)]: 'Name,Year\nOther,1970',
      ['Books ' + owner + '.html']: books(owner, [
        { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] },
      ]),
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [
          { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] },
          { cells: ['Missing', ''] },
        ]
      ),
      [dunePage]: page('<p>Spice</p>'),
    },
    (summary, fetch, body) => {
      assert.equal(summary.wholeDatabaseViews, 0);
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
      assert(body(fetch('Shelf.html')!).includes('Missing'));
      assert(!body(fetch('Shelf.html')!).includes('sourceDatabaseId'));
      assert.equal(summary.linkedDatabaseOwners![0]!.outcome, 'ambiguous');
    }
  );
});

test('an untitled row linking to the database page does not refuse the table', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const untitled = 'c'.repeat(32);
  const folder = 'Books ' + owner;
  const dunePage = folder + '/' + rowFile('Dune', dune);
  // Notion writes a row with an empty title as a link to the database's own
  // page. An export whose database is a CSV never carries that page, so the
  // link reaches nothing: it does not say the row belongs somewhere else.
  const databasePage = folder + '.html';
  await planZipRows(
    {
      [csvFile('Books', owner)]: 'Name,Year\nDune,1965\n,1970',
      // Notion writes an embedded view under the collection's own id.
      'Shelf.html': page(
        '<p>Reading</p>' +
          exportedTable(
            owner,
            'Books',
            ['Name', 'Year'],
            [
              { id: dune, cells: [rowLink(dunePage, 'Dune'), '1965'] },
              {
                id: untitled,
                cells: [rowLink(databasePage, 'Untitled'), '1970'],
              },
            ]
          )
      ),
      [dunePage]: page('<p>Spice</p>'),
    },
    (summary, fetch, body) => {
      const database = fetch(csvFile('Books', owner))!;
      assert.equal(summary.linkedDatabaseOwners![0]!.outcome, 'database');
      assert.equal(summary.linkedDatabaseViews, 1);
      // Shown as the database, not copied into a second one.
      assert.equal(fetch('Shelf.html#inline-db-0'), undefined);
      assert(body(fetch('Shelf.html')!).includes(database.id));
      assert.equal(fetch(dunePage)!.parent_id, database.id);
    }
  );
});

test('a column the export never filled is written as a blank, not left out', async () => {
  // The enrichment asks whether a column holds a value. This is the shape it
  // has to read: a key is always there, so only the value can answer.
  const rows = [{ values: ['Row', ''] }, { values: ['Row 2', '  '] }];
  const columns = planNotionFields(
    ['Name', 'Stage'],
    rows,
    new Set<string>(),
    'Tasks'
  );
  assert.equal(columns.length, 1);
  assert.equal(columns[0]!.field.type, 'text');
  const id = columns[0]!.field.id;
  assert.deepEqual(buildNotionRecordFields(columns, rows[0]!), {
    [id]: { type: 'text', value: '' },
  });
  // The import does not trim text, so spaces survive as a value.
  assert.deepEqual(buildNotionRecordFields(columns, rows[1]!), {
    [id]: { type: 'text', value: '  ' },
  });
});

test('keeps blocks nested under a paragraph at their level', async () => {
  // The wrapper is opened inside the paragraph, as Notion writes it.
  await planZipRows(
    {
      'Nested.html': page(
        '<p id="1" class="">Parent<div class="indented">' +
          '<p id="2" class="">Child<div class="indented">' +
          '<p id="3" class="">Grandchild</p></div></p>' +
          '<ul id="4" class="bulleted_list"><li>Item</li></ul></div></p>' +
          '<p id="5" class="">Next</p>'
      ),
    },
    (_summary, fetch, body) => {
      const { blocks } = JSON.parse(body(fetch('Nested.html')!)) as {
        blocks: Record<
          string,
          {
            type: string;
            parentId: string;
            index: string;
            attrs?: { indent?: number };
            content?: { text?: string }[];
          }
        >;
      };
      const items = new Set(
        Object.entries(blocks)
          .filter(([, block]) =>
            ['bulletList', 'listItem'].includes(block.type)
          )
          .map(([id]) => id)
      );
      assert.deepEqual(
        Object.values(blocks)
          .filter((block) => !items.has(block.parentId))
          .sort((a, b) => (a.index < b.index ? -1 : 1))
          .map((block) => [
            block.type,
            block.content?.[0]?.text ?? null,
            block.attrs?.indent ?? 0,
          ]),
        [
          ['paragraph', 'Parent', 0],
          ['paragraph', 'Child', 1],
          ['paragraph', 'Grandchild', 2],
          ['bulletList', null, 1],
          ['paragraph', 'Next', 0],
        ]
      );
    }
  );
});

const dateRow = (text: string, csv = text) => ({
  values: ['Row', csv, 'x'],
  properties: new Map([
    ['Term', { type: 'date', tags: [], text, checked: undefined }],
  ]),
});
const planTerm = (
  rows: ReturnType<typeof dateRow>[],
  headings = ['Name', 'Term', 'Memo']
) => planNotionFields(headings, rows, new Set<string>(), 'Tasks');

test('a date range is split into a start column and an end column', () => {
  const rows = [
    dateRow(
      '@January 5, 2026 → January 9, 2026',
      'January 5, 2026 → January 9, 2026'
    ),
    dateRow('January 12, 2026'),
    dateRow(''),
  ];
  const columns = planTerm(rows);
  assert.deepEqual(
    columns.map(({ field }) => [field.name, field.type]),
    [
      ['Term', 'date'],
      ['Memo', 'text'],
      ['Term(終了)', 'date'],
    ]
  );
  const [term, memo, end] = columns.map(({ field }) => field);
  assert(term!.index! < end!.index! && end!.index! < memo!.index!);
  const values = rows.map((row) => buildNotionRecordFields(columns, row));
  assert.equal(values[0]![term!.id]!.value, '2026-01-05T00:00:00.000Z');
  assert.equal(values[0]![end!.id]!.value, '2026-01-09T00:00:00.000Z');
  assert.equal(values[1]![term!.id]!.value, '2026-01-12T00:00:00.000Z');
  assert.equal(values[1]![end!.id], undefined);
  assert.equal(values[2]![term!.id], undefined);
});

test('a date range that cannot be split keeps its whole text', () => {
  const range = 'January 5, 2026 → January 9, 2026';
  for (const [rows, headings] of [
    [[dateRow(range), dateRow('January 5, 2026 9:00 AM → January 6, 2026')]],
    [[dateRow('2026-01-05T23:00:00-08:00 → 2026-01-06T23:00:00-08:00')]],
    [[dateRow(range, 'January 5, 2026 → January 8, 2026')]],
    [[dateRow('January 9, 2026 → January 5, 2026')]],
    // The name the end column would take is already in use.
    [[dateRow(range)], ['Name', 'Term', 'Term(終了)']],
  ] as const) {
    const columns = planTerm([...rows], headings && [...headings]);
    assert.equal(columns.length, 2);
    assert.equal(columns[0]!.field.type, 'text');
    assert.equal(
      buildNotionRecordFields(columns, rows[0]!)[columns[0]!.field.id]!.value,
      rows[0]!.values[1]
    );
  }
});

test('an imported table shows the end column beside its start', async () => {
  const termRow = (term: string) =>
    '<table class="properties"><tr class="property-row property-row-date">' +
    '<th>Term</th><td><time>@' +
    term +
    '</time></td></tr></table>' +
    page('<p>Body</p>');
  await planZipRows(
    {
      'Plan.csv':
        'Name,Term,Memo\nFirst,"January 5, 2026 → January 9, 2026",x\nSecond,"January 12, 2026",y\n',
      'Plan/First.html': termRow('January 5, 2026 → January 9, 2026'),
      'Plan/Second.html': termRow('January 12, 2026'),
    },
    (_, fetch) => {
      const database = JSON.parse(fetch('Plan.csv')!.attrs);
      const view = JSON.parse(fetch('Plan.csv#table-view')!.attrs);
      const shown = Object.values(
        view.fields as Record<string, { id: string; index: string }>
      )
        .sort((a, b) => (a.index < b.index ? -1 : 1))
        .map(({ id }) => database.fields[id]?.name ?? id);
      assert.deepEqual(shown, ['name', 'Term', 'Term(終了)', 'Memo']);
    }
  );
});

const propertyRows = (rows: [type: string, name: string, value: string][]) =>
  '<header><h1 class="page-title">Row</h1><table class="properties"><tbody>' +
  rows
    .map(
      ([type, name, value]) =>
        `<tr class="property-row property-row-${type}"><th><span class="icon property-icon"><svg></svg></span>${name}</th><td>${value}</td></tr>`
    )
    .join('') +
  '</tbody></table></header>';
const blockTexts = (content: string) => {
  const { blocks } = JSON.parse(content) as {
    blocks: Record<
      string,
      { type: string; content?: { text?: string; type: string }[] }
    >;
  };
  return Object.values(blocks).flatMap((block) =>
    block.content?.length
      ? [block.content.map((leaf) => leaf.text ?? '').join('')]
      : []
  );
};

test('a table that holds rows of its own becomes a database even when another has its columns', async () => {
  const dune = 'b'.repeat(32);
  const row = 'Shelf/' + rowFile('Dune', dune);
  const files = {
    [csvFile('Films', 'a'.repeat(32))]: 'Name,Year,Studio\nMetropolis,1927,Ufa',
    'Shelf.html': shelf(
      ['Name', 'Year'],
      [{ id: dune, cells: [rowLink(row, 'Dune'), '1965'] }]
    ),
    [row]: propertyRows([['number', 'Year', '1965']]) + page('<p>Spice</p>'),
  };
  for (const reverse of [false, true])
    await planZipRows(
      files,
      (summary, fetch, body) => {
        assert.equal(summary.databases, 2);
        const database = fetch('Shelf.html#inline-db-0')!;
        const record = attributes(fetch(row)!);
        assert(record.type === 'record');
        assert.equal(record.databaseId, database.id);
        assert(JSON.stringify(record.fields).includes('1965'));
        assert(body(fetch('Shelf.html')!).includes(database.id));
        // The database shows the value, so the text does not repeat it.
        assert.deepEqual(blockTexts(body(fetch(row)!)), ['Spice']);
        assert.equal(summary.linkedDatabaseOwners![0]!.outcome, 'owns-rows');
        assert.equal(summary.rowValuePages, 0);
      },
      reverse
    );
});

test('a table that repeats the rows of a known database is not made a second one', async () => {
  const dune = 'b'.repeat(32);
  const row = 'Shelf/' + rowFile('Dune', dune);
  await planZipRows(
    {
      [csvFile('Books', 'a'.repeat(32))]:
        'Name,Year,Studio\nDune,1965,\nSolaris,1961,',
      'Shelf.html': shelf(
        ['Name', 'Year'],
        [{ id: dune, cells: [rowLink(row, 'Dune'), '1965'] }]
      ),
      [row]: propertyRows([['number', 'Year', '1965']]) + page('<p>Spice</p>'),
    },
    (summary, fetch, body) => {
      assert.equal(summary.databases, 1);
      assert.equal(summary.linkedDatabaseOwners![0]!.outcome, 'ambiguous');
      const kept = fetch(row)!;
      assert.equal(attributes(kept).type, 'page');
      assert.deepEqual(blockTexts(body(kept)), ['Year', '1965', 'Spice']);
    }
  );
});

test('a row page without a database keeps its values above its text', async () => {
  const owner = 'a'.repeat(32);
  const known = 'Books ' + owner + '/' + rowFile('Dune', 'b'.repeat(32));
  const lost = 'Lost/' + rowFile('Solaris', 'c'.repeat(32));
  const target = rowFile('Author', 'd'.repeat(32));
  const user = (name: string) =>
    `<span class="user"><span class="icon text-icon user-icon"><span class="user-icon-inner">X</span></span>${name}</span>`;
  const values = propertyRows([
    [
      'multi_select',
      'Labels',
      '<span class="selected-value select-value-color-blue">Space</span><span class="selected-value">Sea</span>',
    ],
    [
      'status',
      'State',
      '<span class="status-value"><div class="status-dot"></div>Read</span>',
    ],
    [
      'date',
      'Term',
      '<time datetime="2026-01-05">January 5, 2026</time> → <time datetime="2026-01-09">January 9, 2026</time>',
    ],
    ['person', 'Readers', user('Ann') + user('Ben')],
    [
      'checkbox',
      'Owned',
      '<input type="checkbox" class="checkbox checkbox-on" checked=""/>',
    ],
    ['text', 'Empty', ''],
    ['text', '', 'Unnamed'],
    ['text', 'Note', `<a href="../${encodeURIComponent(target)}">Author</a>`],
    [
      'file',
      'Files',
      '<span><a href="Solaris/cover.txt">cover.txt</a></span><span><a href="Solaris/empty.txt">empty.txt</a></span>',
    ],
  ]);
  for (const reverse of [false, true])
    await planZipRows(
      {
        [csvFile('Books', owner)]: 'Name,State\nDune,Read',
        [known]: values + page('<p>Spice</p>'),
        [lost]: values + page('<p>Ocean</p>'),
        [target]: page('<p>Author</p>'),
        'Lost/Solaris/cover.txt': 'cover',
        'Lost/Solaris/empty.txt': '',
        'Books/Solaris/cover.txt': 'cover',
      },
      (summary, fetch, body) => {
        assert.equal(attributes(fetch(known)!).type, 'record');
        assert.deepEqual(blockTexts(body(fetch(known)!)), ['Spice']);
        const page = fetch(lost)!;
        assert.equal(attributes(page).type, 'page');
        assert.deepEqual(blockTexts(body(page)), [
          'Labels',
          'Space, Sea',
          'State',
          'Read',
          'Term',
          'January 5, 2026 → January 9, 2026',
          'Readers',
          'Ann, Ben',
          'Owned',
          '☑',
          'Unnamed',
          'Note',
          'Author',
          'Files',
          'empty.txt',
          'Ocean',
        ]);
        assert(body(page).includes(fetch(target)!.id));
        assert.equal(summary.attachments, 1);
        assert.equal(summary.rowValuePages, 1);
        assert(
          summary.warnings.some((warning) =>
            warning.startsWith('Kept the property values of 1 database row ')
          )
        );
      },
      reverse
    );
});

const apiRow = (type: string, text: string, name = 'Count', csv = text) => ({
  values: ['Row', csv],
  properties: new Map([[name, { type, tags: [], text, checked: undefined }]]),
});
const planFromApi = (
  rows: ReturnType<typeof apiRow>[],
  heading: string,
  field: { type: string; options?: string[] } | undefined,
  warnings = new Set<string>()
) => {
  const typed: TypedFromApi[] = [];
  const fallbacks: string[] = [];
  const columns = planNotionFields(
    ['Name', heading],
    rows,
    warnings,
    'Tasks',
    (name) => fallbacks.push(name),
    field && { [heading]: field },
    (entry) => typed.push(entry)
  );
  return { columns, typed, fallbacks, warnings };
};

test("a column the rows cannot type is built from Notion's own schema", () => {
  const rows = [apiRow('number', '3'), apiRow('number', 'about 3')];
  const { columns, typed, fallbacks } = planFromApi(rows, 'Count', {
    type: 'number',
  });
  assert.deepEqual(
    columns.map(({ field }) => [field.name, field.type]),
    [
      ['Count', 'number'],
      ['Count(文字列変換)', 'text'],
    ]
  );
  assert.deepEqual(typed, [
    { name: 'Count', type: 'number', unreadableRows: 1 },
  ]);
  // The column is no longer one the import gave up on.
  assert.deepEqual(fallbacks, []);
  const [count, kept] = columns.map(({ field }) => field);
  assert.deepEqual(buildNotionRecordFields(columns, rows[0]!), {
    [count!.id]: { type: 'number', value: 3 },
  });
  // A cell the number column cannot hold is kept, not dropped.
  assert.deepEqual(buildNotionRecordFields(columns, rows[1]!), {
    [kept!.id]: { type: 'text', value: 'about 3' },
  });
});

test('without the schema the same column stays text, whole', () => {
  const rows = [apiRow('number', '3'), apiRow('number', 'about 3')];
  const { columns, typed, fallbacks } = planFromApi(rows, 'Count', undefined);
  assert.deepEqual(
    columns.map(({ field }) => [field.name, field.type]),
    [['Count', 'text']]
  );
  assert.deepEqual(typed, []);
  assert.deepEqual(fallbacks, ['Count']);
  const id = columns[0]!.field.id;
  assert.deepEqual(buildNotionRecordFields(columns, rows[1]!), {
    [id]: { type: 'text', value: 'about 3' },
  });
});

test('a text column Notion calls a web address becomes one', () => {
  // No CSV can tell a web address from any other text, so this type only
  // ever arrives with the schema.
  const rows = [
    apiRow('text', 'https://example.invalid/a', 'Link'),
    apiRow('text', '', 'Link'),
  ];
  const { columns, typed } = planFromApi(rows, 'Link', { type: 'url' });
  assert.deepEqual(
    columns.map(({ field }) => [field.name, field.type]),
    [['Link', 'url']]
  );
  // A web address column holds any text, so nothing is kept beside it.
  assert.deepEqual(typed, [{ name: 'Link', type: 'url', unreadableRows: 0 }]);
  const id = columns[0]!.field.id;
  assert.deepEqual(buildNotionRecordFields(columns, rows[0]!), {
    [id]: { type: 'string', value: 'https://example.invalid/a' },
  });
  assert.deepEqual(buildNotionRecordFields(columns, rows[1]!), {});
});

test("choices keep Notion's order, and a choice only the rows hold is added", () => {
  const rows = [
    apiRow('text', 'Done', 'Stage'),
    apiRow('text', 'Dropped', 'Stage'),
  ];
  const { columns } = planFromApi(rows, 'Stage', {
    type: 'select',
    options: ['To do', 'Doing', 'Done'],
  });
  const field = columns[0]!.field;
  assert.equal(field.type, 'select');
  if (field.type !== 'select') throw Error('Missing select');
  assert.deepEqual(
    Object.values(field.options ?? {})
      .sort((a, b) => (a.index < b.index ? -1 : 1))
      .map(({ name }) => name),
    ['To do', 'Doing', 'Done', 'Dropped']
  );
});

test('a column whose kept-text name is taken stays text', () => {
  const rows = [apiRow('number', '3'), apiRow('number', 'about 3')];
  const typed: TypedFromApi[] = [];
  const columns = planNotionFields(
    ['Name', 'Count', 'Count(文字列変換)'],
    rows,
    new Set<string>(),
    'Tasks',
    undefined,
    { Count: { type: 'number' } },
    (entry) => typed.push(entry)
  );
  assert.deepEqual(
    columns.map(({ field }) => [field.name, field.type]),
    [
      ['Count', 'text'],
      ['Count(文字列変換)', 'text'],
    ]
  );
  assert.deepEqual(typed, []);
});

test('two columns of one name are left as text, schema or not', () => {
  const rows = [apiRow('number', '3', 'Count')];
  const typed: TypedFromApi[] = [];
  const columns = planNotionFields(
    ['Name', 'Count', 'Count'],
    rows,
    new Set<string>(),
    'Tasks',
    undefined,
    { Count: { type: 'number' } },
    (entry) => typed.push(entry)
  );
  assert.deepEqual(
    columns.map(({ field }) => field.type),
    ['text', 'text']
  );
  assert.deepEqual(typed, []);
});

// Notion writes these as the workspace's wall clock, with no zone after it.
const stampRow = (type: string, datetime: string, shown: string) => ({
  values: ['Row', shown],
  properties: new Map([
    [
      'When',
      { type, tags: [], text: shown, date: datetime, checked: undefined },
    ],
  ]),
});

test('a column of when the row was made becomes an ordinary date column', () => {
  const rows = [
    stampRow('created_time', '2023-03-27T17:42', 'March 27, 2023 5:42 PM'),
    stampRow('created_time', '2024-01-02T09:00', 'January 2, 2024 9:00 AM'),
  ];
  const columns = planNotionFields(
    ['Name', 'When'],
    rows,
    new Set<string>(),
    'Tasks'
  );
  // Not created_at: that one reads this row's history, which is the import.
  assert.deepEqual(
    columns.map(({ field }) => [field.name, field.type]),
    [['When', 'date']]
  );
  const id = columns[0]!.field.id;
  // The clock Notion showed, kept: read where the import runs.
  assert.deepEqual(buildNotionRecordFields(columns, rows[0]!), {
    [id]: { type: 'string', value: new Date('2023-03-27T17:42').toISOString() },
  });
  assert.equal(
    new Date(
      (buildNotionRecordFields(columns, rows[0]!)[id] as { value: string })
        .value
    ).getHours(),
    17
  );
});

test('a date column that carries a time of day is no longer kept as text', () => {
  const rows = [
    stampRow('date', '2026-05-25T15:00', 'May 25, 2026 3:00 PM'),
    stampRow('date', '2026-05-26', 'May 26, 2026'),
  ];
  const fallbacks: string[] = [];
  const columns = planNotionFields(
    ['Name', 'When'],
    rows,
    new Set<string>(),
    'Tasks',
    (name) => fallbacks.push(name)
  );
  assert.deepEqual(
    columns.map(({ field }) => field.type),
    ['date']
  );
  assert.deepEqual(fallbacks, []);
  const id = columns[0]!.field.id;
  const value = (row: (typeof rows)[number]) =>
    (buildNotionRecordFields(columns, row)[id] as { value: string }).value;
  assert.equal(new Date(value(rows[0]!)).getHours(), 15);
  assert.equal(new Date(value(rows[1]!)).getDate(), 26);
});

test('a last edited column goes in beside the rest, when every row has one', () => {
  const rows = [
    stampRow(
      'last_edited_time',
      '2026-10-30T16:35',
      'October 30, 2026 4:35 PM'
    ),
  ];
  const columns = planNotionFields(
    ['Name', 'When'],
    rows,
    new Set<string>(),
    'Tasks'
  );
  assert.deepEqual(
    columns.map(({ field }) => field.type),
    ['date']
  );
});

test('a named time zone reads the same clock wherever the import runs', () => {
  const rows = [
    stampRow('created_time', '2023-03-27T17:42', 'March 27, 2023 5:42 PM'),
  ];
  const read = (zone: string | undefined) => {
    const columns = planNotionFields(
      ['Name', 'When'],
      rows,
      new Set<string>(),
      'Tasks',
      undefined,
      undefined,
      undefined,
      zone
    );
    const id = columns[0]!.field.id;
    return (buildNotionRecordFields(columns, rows[0]!)[id] as { value: string })
      .value;
  };
  // 17:42 in Tokyo is 08:42 the same day in UTC, whatever clock this runs on.
  assert.equal(read('Asia/Tokyo'), '2023-03-27T08:42:00.000Z');
  assert.equal(read('UTC'), '2023-03-27T17:42:00.000Z');
  // The machine decides only when the run names no zone.
  assert.equal(read(undefined), new Date('2023-03-27T17:42').toISOString());
});

test('a named zone holds across a change of clock', () => {
  const rows = [
    stampRow('created_time', '2026-07-01T12:00', 'July 1, 2026 12:00 PM'),
  ];
  const columns = planNotionFields(
    ['Name', 'When'],
    rows,
    new Set<string>(),
    'Tasks',
    undefined,
    undefined,
    undefined,
    'America/New_York'
  );
  const id = columns[0]!.field.id;
  // July is summer time there: four hours behind UTC, not five.
  assert.equal(
    (buildNotionRecordFields(columns, rows[0]!)[id] as { value: string }).value,
    '2026-07-01T16:00:00.000Z'
  );
});

test('with no zone named, a time of day with no zone is said once', () => {
  const warned: string[] = [];
  planNotionFields(
    ['Name', 'When'],
    [stampRow('created_time', '2023-03-27T17:42', 'March 27, 2023 5:42 PM')],
    new Set<string>(),
    'Tasks',
    undefined,
    undefined,
    undefined,
    undefined,
    () => warned.push('zoneless')
  );
  assert.deepEqual(warned, ['zoneless']);
  // A day with no time of day needs no clock, so nothing is said.
  warned.length = 0;
  planNotionFields(
    ['Name', 'When'],
    [stampRow('date', '2026-05-26', 'May 26, 2026')],
    new Set<string>(),
    'Tasks',
    undefined,
    undefined,
    undefined,
    undefined,
    () => warned.push('zoneless')
  );
  assert.deepEqual(warned, []);
  // Nor when the run named one.
  planNotionFields(
    ['Name', 'When'],
    [stampRow('created_time', '2023-03-27T17:42', 'March 27, 2023 5:42 PM')],
    new Set<string>(),
    'Tasks',
    undefined,
    undefined,
    undefined,
    'Asia/Tokyo',
    () => warned.push('zoneless')
  );
  assert.deepEqual(warned, []);
});

type FieldRows = Parameters<typeof planNotionFields>[1];
/** Columns by name with their type, and each row's values by column name. */
const readFields = (
  rows: FieldRows,
  api?: Parameters<typeof planNotionFields>[5],
  zone: string | undefined = 'Asia/Tokyo',
  headings = ['Name', 'When']
) => {
  const columns = planNotionFields(
    headings,
    rows,
    new Set<string>(),
    'Tasks',
    undefined,
    api,
    undefined,
    zone
  );
  return {
    types: Object.fromEntries(
      columns.map(({ field }) => [field.name, field.type])
    ),
    values: rows.map((row) => {
      const fields = buildNotionRecordFields(columns, row);
      return Object.fromEntries(
        columns.flatMap(({ field, options }) => {
          const value = (fields[field.id] as { value?: unknown } | undefined)
            ?.value;
          if (value === undefined) return [];
          const names = new Map(
            [...(options?.values() ?? [])].map(({ id, name }) => [id, name])
          );
          return [
            [
              field.name,
              Array.isArray(value)
                ? value.map((id) => names.get(id as string))
                : value,
            ],
          ];
        })
      );
    }),
  };
};
const csvRow = (cell: string) => ({ values: ['Row', cell] });
const dated = stampRow('date', '2026-01-05', 'January 5, 2026');
const KEPT = 'When(文字列変換)';

test('a row with only its CSV has its dates read', () => {
  const read = (cell: string, zone?: string) =>
    readFields([dated, csvRow(cell)], { When: { type: 'date' } }, zone)
      .values[1]!;
  for (const [cell, instant] of [
    ['March 4, 2030 11:26 AM', '2030-03-04T02:26:00.000Z'],
    ['March 4, 2030 11:26 PM', '2030-03-04T14:26:00.000Z'],
    // 12 AM opens the day and 12 PM is noon.
    ['March 4, 2030 12:05 AM', '2030-03-03T15:05:00.000Z'],
    ['March 4, 2030 12:05 PM', '2030-03-04T03:05:00.000Z'],
    ['March 4, 2030 17:00', '2030-03-04T08:00:00.000Z'],
    ['2030/03/04 17:00', '2030-03-04T08:00:00.000Z'],
    ['2030/03/04 5:00 PM', '2030-03-04T08:00:00.000Z'],
    ['2030/03/04', '2030-03-04T00:00:00.000Z'],
    // A zone in the cell wins over the one the run names.
    ['March 4, 2030 8:06 AM (UTC)', '2030-03-04T08:06:00.000Z'],
    ['2030/03/04 13:15 (GMT+9)', '2030-03-04T04:15:00.000Z'],
    ['2030/03/04 13:15 (GMT-3:30)', '2030-03-04T16:45:00.000Z'],
  ] as const)
    assert.deepEqual(read(cell), { When: instant }, cell);
  assert.deepEqual(read('March 4, 2030 11:26 AM', 'America/New_York'), {
    When: '2030-03-04T16:26:00.000Z',
  });
  for (const cell of [
    // The day or the month first: which is not said.
    '02/03/2026',
    'February 30, 2024 11:26 AM',
    '2024/02/30',
    'March 4, 2030 13:24 PM',
    'March 4, 2030 0:24 AM',
    'March 4, 2030 24:00',
    'March 4, 2030 11:26 AM (EST)',
    'March 4, 2030 11:26 AM (GMT+99)',
    'March 4, 2030 11:00 AM → sometime',
    '2030/03/05 10:00 (GMT+9) → 2030/03/04 11:00 (GMT+9)',
  ])
    assert.deepEqual(read(cell), { [KEPT]: cell }, cell);
});

test('a range with a time gives its days, and keeps its text', () => {
  const read = (cell: string) =>
    readFields([dated, csvRow(cell)], { When: { type: 'date' } });
  // The day is the one written, whatever clock the time is on.
  for (const cell of [
    'March 4, 2030 10:00 AM → 11:00 AM',
    'March 4, 2030 1:00 AM (GMT+9) → 1:30 AM',
    '2030/03/04 10:00 (GMT+9) → 11:00',
  ]) {
    const { types, values } = read(cell);
    assert.deepEqual(
      values[1],
      { When: '2030-03-04T00:00:00.000Z', [KEPT]: cell },
      cell
    );
    assert.deepEqual(types, { When: 'date', [KEPT]: 'text' });
  }
  const long = '2030/03/04 10:00 (GMT+9) → 2030/03/05 11:00 (GMT+9)';
  assert.deepEqual(read(long).values[1], {
    When: '2030-03-04T00:00:00.000Z',
    'When(終了)': '2030-03-05T00:00:00.000Z',
    [KEPT]: long,
  });
});

test('a column with no cell of its type stays the text it is', () => {
  const rows = [csvRow('50%'), csvRow('100%'), csvRow('')].map((row) => ({
    ...row,
    properties: stampRow('number', '', row.values[1]!).properties,
  }));
  const { types, values } = readFields(rows, { When: { type: 'number' } });
  assert.deepEqual(types, { When: 'text' });
  assert.deepEqual(values[0], { When: '50%' });
});

test('columns kept for unreadable cells are hidden in every view', async () => {
  const id = 'a'.repeat(32);
  const csv = 'Tasks ' + id + '_all.csv';
  const row = (name: string, count: string) =>
    '<article><h1 class="page-title">' +
    name +
    '</h1><table class="properties"><tr class="property-row property-row-number"><th>Count</th><td>' +
    count +
    '</td></tr><tr class="property-row property-row-text"><th>Seen</th><td>x</td></tr></table></article>';
  await planZipRows(
    {
      [csv]: 'Name,Count\nOne,3\nTwo,about 3\n',
      ['Tasks ' + id + '/One.html']: row('One', '3'),
      ['Tasks ' + id + '/Two.html']: row('Two', 'about 3'),
    },
    (plan, fetch) => {
      const database = attributes(fetch(csv)!);
      assert(database.type === 'database');
      const kept = Object.values(database.fields).find(
        ({ name }) => name === 'Count(文字列変換)'
      )!;
      const view = attributes(fetch(csv + '#table-view')!);
      assert(view.type === 'database_view');
      assert.deepEqual(
        Object.values(view.fields!).map(({ id, display }) => [
          id === kept.id,
          display,
        ]),
        [
          [false, true],
          [false, true],
          [true, false],
        ]
      );
      // What the export's table left out is said, and what it holds is not.
      assert.deepEqual(plan.columnsNotExported, [
        { path: csv, name: 'Seen', type: 'text', rows: 2 },
        { path: csv, name: 'Uses', type: 'relation' },
      ]);
      assert(
        planDifferences(plan).some(
          ({ code, setting }) =>
            code === 'zip-column-not-exported' && setting === 'Uses'
        )
      );
      assert.equal(plan.databasesWithoutSchema, undefined);
    },
    false,
    undefined,
    false,
    {
      format: 1,
      fetchedAt: '2026-01-01T00:00:00.000Z',
      missing: [],
      databases: {
        [id]: {
          fields: {
            Title: { type: 'title' },
            Count: { type: 'number' },
            Uses: { type: 'relation' },
          },
          schemaOnly: true,
          rows: [],
        },
      },
    }
  );
});

test('a time in the CSV agrees with the same time in the HTML', () => {
  const read = (html: string, text: string, cell: string) => ({
    ...readFields(
      [dated, { ...stampRow('date', html, text), values: ['Row', cell] }],
      { When: { type: 'date' } }
    ).values[1],
  });
  const shown = 'March 4, 2030 11:26 AM';
  // The CSV stops at the minute.
  assert.deepEqual(read('2030-03-04T11:26:37', shown, shown), {
    When: '2030-03-04T02:26:37.000Z',
  });
  assert.deepEqual(read('2030-03-04T11:25', shown, shown), { [KEPT]: shown });
  // The datetime never names the zone. The text or the CSV may.
  const utc = shown + ' (UTC)';
  assert.deepEqual(read('2030-03-04T11:26', utc, utc), {
    When: '2030-03-04T11:26:00.000Z',
  });
  assert.deepEqual(read('2030-03-04T11:26', shown, utc), {
    When: '2030-03-04T11:26:00.000Z',
  });
  const unread = shown + ' (EST)';
  assert.deepEqual(read('2030-03-04T11:26', shown, unread), {
    [KEPT]: unread,
  });
});

test('a range keeps its last day where the schema types the column', () => {
  const range = '2026/01/05 → 2026/01/09';
  const timed = '2026/01/05 10:00 (GMT+9) → 11:00';
  const { types, values } = readFields([dated, csvRow(range), csvRow(timed)], {
    When: { type: 'date' },
  });
  assert.deepEqual(types, {
    When: 'date',
    'When(終了)': 'date',
    [KEPT]: 'text',
  });
  assert.deepEqual(values.slice(1), [
    {
      When: '2026-01-05T00:00:00.000Z',
      'When(終了)': '2026-01-09T00:00:00.000Z',
    },
    { When: '2026-01-05T00:00:00.000Z', [KEPT]: timed },
  ]);
  // With the name of the last day taken, the column stays text whole.
  assert.deepEqual(
    readFields(
      [dated, csvRow(range), csvRow(timed)],
      { When: { type: 'date' } },
      undefined,
      ['Name', 'When', 'When(終了)']
    ).types,
    { When: 'text', 'When(終了)': 'text' }
  );
});

test('one row with only its CSV does not turn a column into text', () => {
  const stamp = 'March 27, 2023 5:42 PM';
  assert.deepEqual(
    readFields([
      stampRow('created_time', '2023-03-27T17:42', stamp),
      csvRow('March 4, 2030 11:26 AM'),
    ]).types,
    { When: 'date' }
  );
  const tagged = (...names: string[]) => ({
    values: ['Row', names.join(', ')],
    properties: new Map([
      [
        'When',
        {
          type: 'multi_select',
          text: names.join(''),
          tags: names.map((name) => ({ name })),
        },
      ],
    ]),
  });
  const { types, values } = readFields([
    tagged('Red', 'Blue'),
    tagged('Green'),
    csvRow('Green, Red'),
  ]);
  assert.deepEqual(types, { When: 'multi_select' });
  assert.deepEqual(values[2], { When: ['Green', 'Red'] });
  // A part that is no option may be half of a name with a comma in it.
  assert.deepEqual(
    readFields([tagged('Red', 'Blue'), csvRow('Red, Pink')]).types,
    { When: 'text' }
  );
  assert.deepEqual(
    readFields([tagged('Red, Blue'), tagged('Red'), csvRow('Red, Red')]).types,
    { When: 'text' }
  );
});

test('a time found only in the CSV asks for a zone too', () => {
  const warned: string[] = [];
  const plan = (cell: string) =>
    planNotionFields(
      ['Name', 'When'],
      [dated, csvRow(cell)],
      new Set<string>(),
      'Tasks',
      undefined,
      { When: { type: 'date' } },
      undefined,
      undefined,
      () => warned.push(cell)
    );
  plan('March 4, 2030');
  plan('March 4, 2030 11:26 AM (UTC)');
  assert.deepEqual(warned, []);
  plan('March 4, 2030 11:26 AM');
  assert.deepEqual(warned, ['March 4, 2030 11:26 AM']);
});

const relationCell = (name: string, file: string) =>
  name + ' (Folder/' + name.replaceAll(' ', '%20') + '%20' + file + '.html)';

// A relation cell, and what the import was able to make of it. Nothing a
// column was not made to point at may reach a record: the rows travel to
// everyone the database is shared with, who need not be able to see what a
// cell names. The names are reported where the import runs instead.
const planRelation = (
  rows: { values: string[]; properties: Map<string, unknown> }[],
  known: Record<string, { recordId: string; databaseId: string }>
) => {
  const withheld: Record<string, unknown>[] = [];
  const columns = planNotionFields(
    ['Name', 'Uses'],
    rows,
    new Set<string>(),
    'Tasks',
    undefined,
    { Uses: { type: 'relation' } },
    undefined,
    undefined,
    undefined,
    ((_row: unknown, href: string) => {
      const match = decodeURIComponent(href).match(/([0-9a-f]{32})\.html$/);
      return match ? known[match[1]!] : undefined;
    }) as never,
    ((entry: Record<string, unknown>) => withheld.push(entry)) as never
  );
  return { columns, withheld };
};

// Everything a record, a column or a choice would carry to the destination,
// as one string. Nothing withheld may be found anywhere in it.
const everythingShared = (
  columns: ReturnType<typeof planNotionFields>,
  rows: { values: string[]; properties: Map<string, unknown> }[]
) =>
  JSON.stringify([
    columns.map(({ field }) => field),
    rows.map((row) => buildNotionRecordFields(columns, row)),
  ]);

const alpha = 'a'.repeat(32);
const stray = 'f'.repeat(32);
const elsewhere = 'e'.repeat(32);
const found = { [alpha]: { recordId: 'rec-a', databaseId: 'db-one' } };
const cell = (...names: [string, string][]) =>
  names.map(([name, file]) => relationCell(name, file)).join(', ');
const rowsOf = (...cells: string[]) =>
  cells.map((value, order) => ({
    values: ['Row ' + (order + 1), value],
    properties: new Map([['Uses', { type: 'relation', tags: [], text: '' }]]),
  }));

test('a relation column names the rows it points at', () => {
  const rows = rowsOf(cell(['Alpha', alpha]));
  const { columns, withheld } = planRelation(rows, found);
  assert.deepEqual(
    columns.map(({ field }) => [field.name, field.type]),
    [['Uses', 'relation']]
  );
  // The column points at the database its rows are in, so the app can show
  // their names.
  assert.equal(
    (columns[0]!.field as { databaseId?: string }).databaseId,
    'db-one'
  );
  assert.deepEqual(buildNotionRecordFields(columns, rows[0]!), {
    [columns[0]!.field.id]: { type: 'string_array', value: ['rec-a'] },
  });
  assert.deepEqual(withheld, []);
});

test('a row the export never wrote is named in the report, nowhere else', () => {
  const rows = rowsOf(cell(['Alpha', alpha], ['Missing', stray]));
  const { columns, withheld } = planRelation(rows, found);
  // The one it found is still named.
  assert.deepEqual(buildNotionRecordFields(columns, rows[0]!), {
    [columns[0]!.field.id]: { type: 'string_array', value: ['rec-a'] },
  });
  // Neither the name nor the file of the one it did not is anywhere a
  // reader of the destination could reach.
  const shared = everythingShared(columns, rows);
  assert.equal(shared.includes('Missing'), false);
  assert.equal(shared.includes(stray), false);
  assert.equal(shared.includes('文字列変換'), false);
  // It is in the report the run keeps, with why.
  assert.deepEqual(
    withheld.map(({ name, target, reason }) => [name, target, reason]),
    [['Uses', 'Missing', 'not-found']]
  );
});

test('a row in another database is named in the report, nowhere else', () => {
  const rows = rowsOf(cell(['Alpha', alpha], ['Elsewhere', elsewhere]));
  const { columns, withheld } = planRelation(rows, {
    ...found,
    [elsewhere]: { recordId: 'rec-e', databaseId: 'db-two' },
  });
  assert.deepEqual(buildNotionRecordFields(columns, rows[0]!), {
    [columns[0]!.field.id]: { type: 'string_array', value: ['rec-a'] },
  });
  const shared = everythingShared(columns, rows);
  assert.equal(shared.includes('Elsewhere'), false);
  assert.equal(shared.includes(elsewhere), false);
  assert.equal(shared.includes('rec-e'), false);
  assert.deepEqual(
    withheld.map(({ target, reason }) => [target, reason]),
    [['Elsewhere', 'other-database']]
  );
});

test('a relation that found nothing is an empty column, not names', () => {
  const rows = rowsOf(cell(['Missing', stray]), cell(['Other', elsewhere]));
  const { columns, withheld } = planRelation(rows, {});
  // The column stays what Notion says it is, and stands empty. Writing the
  // names into it instead would show them to everyone the rows reach.
  assert.deepEqual(
    columns.map(({ field }) => [field.name, field.type]),
    [['Uses', 'relation']]
  );
  assert.equal(
    (columns[0]!.field as { databaseId?: string }).databaseId,
    undefined
  );
  for (const row of rows)
    assert.deepEqual(buildNotionRecordFields(columns, row), {});
  const shared = everythingShared(columns, rows);
  for (const absent of ['Missing', 'Other', stray, elsewhere])
    assert.equal(shared.includes(absent), false);
  assert.deepEqual(
    withheld.map(({ target, reason }) => [target, reason]),
    [
      ['Missing', 'not-found'],
      ['Other', 'not-found'],
    ]
  );
});

test('without a way to find the rows, a relation stays text', () => {
  // An import with no archive to look in cannot tell a relation from any
  // other column, and reads it as the export wrote it, as it always has.
  const rows = rowsOf(cell(['Alpha', alpha]));
  const plain = planNotionFields(
    ['Name', 'Uses'],
    rows,
    new Set<string>(),
    'Tasks',
    undefined,
    { Uses: { type: 'relation' } }
  );
  assert.deepEqual(
    plain.map(({ field }) => field.type),
    ['text']
  );
});

test('a relation cell is read through brackets, commas and unclosed names', () => {
  const id = (c: string) => c.repeat(32);
  // Notion leaves a bracket in a name as it is and writes a space as %20,
  // so the file is the only part of a cell with no spaces in it. It also
  // drops a closing bracket from a name it has shortened.
  const cell =
    'Plan (draft) (Folder/Plan%20(draft)%20' +
    id('a') +
    '.html), ' +
    'Rig (floating (Folder/Rig%20(floating%20' +
    id('b') +
    '.html), ' +
    'Red, green and blue (Folder/Red,%20green%20and%20blue%20' +
    id('c') +
    '.html)';
  assert.deepEqual(readRelationTargets(cell), [
    {
      name: 'Plan (draft)',
      href: 'Folder/Plan%20(draft)%20' + id('a') + '.html',
    },
    {
      name: 'Rig (floating',
      href: 'Folder/Rig%20(floating%20' + id('b') + '.html',
    },
    {
      name: 'Red, green and blue',
      href: 'Folder/Red,%20green%20and%20blue%20' + id('c') + '.html',
    },
  ]);
});

test('a relation cell naming a row the export never wrote keeps the name', () => {
  const id = 'd'.repeat(32);
  assert.deepEqual(
    readRelationTargets('Written (Folder/Written%20' + id + '.html), Absent'),
    [
      { name: 'Written', href: 'Folder/Written%20' + id + '.html' },
      { name: 'Absent' },
    ]
  );
  // An empty cell names nothing at all.
  assert.deepEqual(readRelationTargets(''), []);
});

test('a relation holds its names back with no cell of Notion to go on', () => {
  // Whether Notion's own row was matched to the exported one decides what
  // is known about the column's type. It must not decide whether the names
  // in its cells are written into the records: unasked, the column stays
  // the text the export wrote, and the names go in with it.
  const rows = [
    {
      values: ['Row one', cell(['Alpha', alpha], ['Missing', stray])],
      properties: new Map<string, never>(),
    },
  ];
  const { columns, withheld } = planRelation(rows, found);
  assert.deepEqual(
    columns.map(({ field }) => [field.name, field.type]),
    [['Uses', 'relation']]
  );
  assert.deepEqual(buildNotionRecordFields(columns, rows[0]!), {
    [columns[0]!.field.id]: { type: 'string_array', value: ['rec-a'] },
  });
  const shared = everythingShared(columns, rows);
  assert.equal(shared.includes('Missing'), false);
  assert.equal(shared.includes(stray), false);
  assert.deepEqual(
    withheld.map(({ target, reason }) => [target, reason]),
    [['Missing', 'not-found']]
  );
});

test('a page keeps its sentences, cards, tables, columns and files', async () => {
  const page1 = 'Page ' + '1'.repeat(32);
  const other = 'Other ' + '2'.repeat(32) + '.html';
  const child = page1 + '/Child ' + '3'.repeat(32) + '.html';
  const url = 'https://example.com/guide';
  const href = (path: string) => encodeURI(path);
  const report = '<p>Chart</p><script>draw()</script>';
  await planZipRows(
    {
      [page1 + '.html']: page(
        `<ul><li>See <a href="${href(other)}">Other</a> and <a href="${href(child)}">Child</a> by <time datetime="2030-02-03">@February 3</time>, please</li></ul>` +
          `<figure id="b"><a href="${url}" class="bookmark source"><div class="bookmark-info"><div class="bookmark-text"><div class="bookmark-title">A guide</div><div class="bookmark-description">How to start</div></div><div class="bookmark-href"><img src="https://example.com/favicon.ico" class="icon bookmark-icon"/>${url}</div></div></a></figure>` +
          '<div class="column-list"><div class="column" style="width:50%"><table class="simple-table"><tbody><tr class="block-color-blue_background"><td style="width:240px">Cell</td></tr></tbody></table></div><div class="column" style="width:50%"></div></div>' +
          '<h4>Small <span style="border-bottom:0.05em solid">print</span></h4>' +
          `<iframe src="${url}"></iframe>` +
          '<figure id="f"><div class="source"><a href="files/_A_.html" data-notion-file-alias="【A】.html">_A_.html</a></div></figure>'
      ),
      [other]: page('<p>Other body</p>'),
      [child]: page('<p>Child body</p>'),
      'files/_A_.html': report,
    },
    (summary, fetch, body) => {
      const planned = fetch(page1 + '.html')!;
      const blocks = Object.values(
        (
          JSON.parse(body(planned)) as {
            blocks: Record<
              string,
              {
                type: string;
                attrs?: Record<string, unknown>;
                content?: {
                  type: string;
                  text?: string;
                  marks?: { type: string; attrs?: { href?: string } }[];
                }[];
              }
            >;
          }
        ).blocks
      );
      assert.deepEqual(blockTexts(body(planned)), [
        'See Other and Child by @February 3, please',
        'A guideHow to start',
        'Cell',
        'Small print',
        url,
      ]);
      const texts = blocks.flatMap((block) => block.content ?? []);
      const markOf = (text: string) =>
        texts.find((leaf) => leaf.text === text)?.marks?.[0];
      assert(markOf('Child')!.attrs!.href!.endsWith(fetch(child)!.id));
      assert.equal(markOf('A guide')!.attrs!.href, url);
      assert.equal(markOf('print')!.type, 'underline');
      assert.equal(markOf(url)!.attrs!.href, url);
      assert(!blocks.some((block) => block.type === 'columnList'));
      assert.deepEqual(
        blocks.find((block) => block.type === 'tableCell')!.attrs,
        { colwidth: [240], backgroundColor: 'blue' }
      );
      assert(blocks.some((block) => block.type === 'heading3'));
      assert(blocks.some((block) => block.type === 'file'));
      assert.equal(summary.attachments, 1);
      assert.equal(fetch('files/_A_.html'), undefined);
    }
  );
});

test('a link to a page outside the export leads to Notion', async () => {
  const from = 'From ' + '1'.repeat(32) + '.html';
  const moved = 'Team/Moved ' + '2'.repeat(32) + '.html';
  const gone = '3'.repeat(32);
  await planZipRows(
    {
      [from]: page(
        `<p><a href="Team/Gone%20${gone}.html">Gone</a></p>` +
          `<p><a href="Old/Moved%20${'2'.repeat(32)}.html">Moved</a></p>`
      ),
      [moved]: page('<p>Here</p>'),
    },
    (summary, fetch, body) => {
      const text = body(fetch(from)!);
      assert(text.includes(`"https://www.notion.so/${gone}"`));
      assert(text.includes(fetch(moved)!.id));
      assert(
        summary.warnings.includes(
          'Links to pages outside the export lead to those pages in Notion.'
        )
      );
    }
  );
});

test('an embedded database shows its name once', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const databasePath = 'Books ' + owner + '.html';
  const rows = [
    { id: dune, cells: [rowLink(rowFile('Dune', dune), 'Dune'), '1965'] },
  ];
  const table = (block: string) =>
    exportedTable(block, 'Books', ['Name', 'Year'], rows);
  const embed = (title: string, block: string) =>
    `<div id="${block}" class="collection-content"><h4 class="collection-title">${title}</h4><div class="collection-content-wrapper">` +
    /<table[^]*<\/table>/.exec(table(block))![0] +
    '</div></div>';
  await planZipRows(
    {
      [csvFile('Books', owner)]: 'Name,Year\nDune,1965',
      [databasePath]: page(table(owner)),
      'Shelf.html': page(
        '<p>Shelf</p>' +
          embed('Books', 'd'.repeat(32)) +
          embed('To read', 'e'.repeat(32))
      ),
      [rowFile('Dune', dune)]: page('<p>Spice</p>'),
    },
    (summary, fetch, body) => {
      assert.equal(summary.linkedDatabaseViews, 2);
      // A title of the view's own says something the name does not.
      assert.deepEqual(blockTexts(body(fetch('Shelf.html')!)), [
        'Shelf',
        'To read',
      ]);
    }
  );
});

test('a row page without a database keeps no name of a related row outside the import', async () => {
  const lost = 'Lost/' + rowFile('Solaris', 'c'.repeat(32));
  const author = rowFile('Author', 'd'.repeat(32));
  const gone = 'f'.repeat(32);
  await planZipRows(
    {
      [lost]:
        propertyRows([
          [
            'relation',
            'Written by',
            `<a href="../${encodeURI(author)}">Author</a><a href="../Private/Secret%20${gone}.html"><span class="icon">📄</span>Secret</a>`,
          ],
          ['relation', 'Client', `<a href="Hidden%20${gone}.html">Hidden</a>`],
        ]) + page('<p>Ocean</p>'),
      [author]: page('<p>Author body</p>'),
    },
    (summary, fetch, body) => {
      const kept = fetch(lost)!;
      assert.equal(attributes(kept).type, 'page');
      assert.deepEqual(blockTexts(body(kept)), [
        'Written by',
        'Author',
        'Ocean',
      ]);
      assert(body(kept).includes(fetch(author)!.id));
      assert.doesNotMatch(
        body(kept) + JSON.stringify(attributes(kept)),
        new RegExp('Secret|Hidden|Private|' + gone)
      );
      assert.deepEqual(
        summary.relationsWithheld.map(({ database, path, name, target }) => [
          database,
          path,
          name,
          target,
        ]),
        [
          [undefined, lost, 'Written by', 'Secret'],
          [undefined, lost, 'Client', 'Hidden'],
        ]
      );
      assert.equal(summary.relationsWithheldCount, 2);
      const notices = planDifferences(summary).filter(
        ({ code }) => code === 'relation-withheld'
      );
      assert.deepEqual(
        notices.map(({ setting, count }) => [setting, count]),
        [
          ['Written by', 1],
          ['Client', 1],
        ]
      );
      assert.doesNotMatch(JSON.stringify(notices), /Secret|Hidden/);
    }
  );
});

test('a rollup keeps no name of a related row outside the import', async () => {
  const owner = 'a'.repeat(32);
  const dune = 'Books ' + owner + '/' + rowFile('Dune', 'b'.repeat(32));
  const lost = 'Lost/' + rowFile('Stray', 'c'.repeat(32));
  const series = rowFile('Solaris', 'd'.repeat(32));
  const values = propertyRows([
    [
      'relation',
      'Series',
      `<a href="../${encodeURI(series)}">Solaris</a><a href="../Private/Secret%20${'f'.repeat(32)}.html">Secret</a>`,
    ],
    ['rollup', 'Titles', 'Solaris, Secret'],
    ['rollup', 'Count', '2'],
    ['rollup', 'States', 'Reading,Done'],
  ]);
  await planZipRows(
    {
      [csvFile('Books', owner)]:
        'Name,Titles,Count,States\nDune,"Solaris, Secret",2,"Reading,Done"',
      [dune]: values + page('<p>Spice</p>'),
      [lost]: values + page('<p>Ocean</p>'),
      [series]: page('<p>Series</p>'),
    },
    (summary, fetch, body) => {
      const record = attributes(fetch(dune)!);
      assert(record.type === 'record');
      assert.deepEqual(
        Object.values(record.fields).map(({ value }) => value),
        ['Solaris', '2', 'Reading,Done']
      );
      assert.equal(attributes(fetch(lost)!).type, 'page');
      assert.deepEqual(blockTexts(body(fetch(lost)!)), [
        'Series',
        'Solaris',
        'Titles',
        'Solaris',
        'Count',
        '2',
        'States',
        'Reading,Done',
        'Ocean',
      ]);
      assert.deepEqual(
        summary.relationsWithheld
          .filter(({ name }) => name === 'Titles')
          .map(({ path, target, reason, rollup }) => [
            path,
            target,
            reason,
            rollup,
          ]),
        [
          [dune, 'Secret', 'not-found', true],
          [lost, 'Secret', 'not-found', undefined],
        ]
      );
      const notices = planDifferences(summary).filter(
        ({ code, setting }) =>
          code === 'relation-withheld' && setting === 'Titles'
      );
      assert.equal(notices.length, 2);
      assert.doesNotMatch(
        JSON.stringify([notices, summary.warnings]),
        /Secret/
      );
    }
  );
});

test('formulas and rollups that give what the export shows go on calculating', async () => {
  const [tasks, projects] = ['1'.repeat(32), '2'.repeat(32)];
  const task = (name: string, id: string) =>
    `Tasks ${tasks}/` + rowFile(name, id.repeat(32));
  const project = (name: string, id: string) =>
    `Projects ${projects}/` + rowFile(name, id.repeat(32));
  const [sand, spice] = [task('Sand', 'a'), task('Spice', 'b')];
  const [dune, moon] = [project('Dune', 'c'), project('Moon', 'd')];
  const cell = (...paths: string[]) =>
    paths
      .map((path) => {
        const name = path.split('/')[1]!.split(' ')[0];
        return `${name} (../${encodeURI(path)})`;
      })
      .join(', ');
  const number = (value: string) =>
    propertyRows([['number', 'Hours', value]]) + page('<p>Body</p>');
  const row = (total: string) =>
    propertyRows([
      ['number', 'Planned', '4'],
      ['rollup', 'Total', total],
    ]) + page('<p>Body</p>');
  const expression = (text: string) => ({ type: 'formula', expression: text });
  const rows: RowsFile = {
    format: 1,
    fetchedAt: '2026-01-01T00:00:00.000Z',
    missing: [],
    databases: {
      [tasks]: {
        fields: { Name: { type: 'title' }, Hours: { type: 'number' } },
        rows: [],
        schemaOnly: true,
      },
      [projects]: {
        fields: {
          Name: { type: 'title' },
          Planned: { type: 'number' },
          Tasks: { type: 'relation' },
          Total: {
            type: 'rollup',
            rollup: { relation: 'Tasks', target: 'Hours', function: 'sum' },
          },
          Used: expression('prop("Total") / prop("Planned")'),
          // No cell says what this is.
          Extra: { type: 'number' },
          Sum: expression('prop("Extra") + prop("Planned")'),
          Wrong: expression('prop("Planned") + 1'),
          Today: expression('now()'),
        },
        rows: [],
        schemaOnly: true,
      },
    },
  };
  await planZipRows(
    {
      [csvFile('Tasks', tasks)]: 'Name,Hours\nSand,2\nSpice,3',
      [sand]: number('2'),
      [spice]: number('3'),
      [csvFile('Projects', projects)]: [
        'Name,Planned,Tasks,Total,Used,Wrong,Today,Extra,Sum',
        `Dune,4,"${cell(sand, spice)}",5,1.25,5,"May 1, 2026 9:00 AM",,4`,
        `Moon,4,${cell(sand)},2,0.5,6,"May 1, 2026 9:00 AM",,4`,
      ].join('\n'),
      [dune]: row('5'),
      [moon]: row('2'),
    },
    (summary, fetch) => {
      const database = attributes(fetch(csvFile('Projects', projects))!);
      assert(database.type === 'database');
      const fields = Object.values(database.fields);
      const find = (name: string) =>
        fields.find((field) => field.name === name)!;
      const [total, used] = [find('Total'), find('Used')];
      assert.deepEqual(
        [...fields]
          .sort((a, b) => (a.index < b.index ? -1 : 1))
          .map(({ name, type }) => [name, type]),
        [
          ['Planned', 'number'],
          ['Tasks', 'relation'],
          ['Total', 'rollup'],
          ['Used', 'rollup'],
          ['Wrong', 'text'],
          ['Today', 'text'],
          ['Extra', 'number'],
          ['Sum', 'rollup'],
          ['Total(Notionの値)', 'text'],
          ['Used(Notionの値)', 'text'],
          ['Sum(Notionの値)', 'text'],
        ]
      );
      const source = attributes(fetch(csvFile('Tasks', tasks))!);
      assert(source.type === 'database');
      assert(total.type === 'rollup' && used.type === 'rollup');
      assert.equal(total.relationFieldId, find('Tasks').id);
      assert.equal(total.targetFieldId, Object.keys(source.fields)[0]);
      assert.equal(total.aggregation, 'sum');
      assert.equal(used.resultType, 'number');
      assert(
        used.expression!.includes(`[${total.id}] / [${find('Planned').id}]`)
      );

      // What Notion showed stays with the row, where no view shows it.
      const record = attributes(fetch(dune)!);
      assert(record.type === 'record');
      assert.equal(record.fields[total.id], undefined);
      const kept = find('Used(Notionの値)').id;
      assert.deepEqual(record.fields[kept], { type: 'text', value: '1.25' });
      const view = attributes(
        fetch(csvFile('Projects', projects) + '#table-view')!
      );
      assert(view.type === 'database_view');
      assert.equal(view.fields![kept]!.display, false);
      assert.equal(view.fields![used.id]!.display, true);

      // The export has these columns, whatever they are called now.
      assert.equal(summary.columnsNotExported, undefined);

      const why = new Map(
        summary.calculations!.map(({ name, problems }) => [name, problems])
      );
      assert.equal(why.get('Used'), undefined);
      assert.deepEqual(why.get('Today'), [{ reason: 'time', detail: 'now' }]);
      const wrong = summary.calculations!.find(({ name }) => name === 'Wrong')!;
      assert('different' in wrong);
      assert.deepEqual([wrong.different!.count, wrong.different!.rows], [1, 2]);
      assert.equal(wrong.different!.examples[0]!.calculated, '5');
    },
    false,
    undefined,
    false,
    rows
  );
});

test('a link to a database inside another page leads to that database', async () => {
  const tasks = '2'.repeat(32);
  const gone = '8'.repeat(32);
  const home = rowFile('Home', '1'.repeat(32));
  const note = rowFile('Note', '5'.repeat(32));
  const hrefs = [
    `Home/Tasks%20${tasks}.csv`,
    `Home/Tasks%20${tasks}_all.csv`,
    `Home/Tasks%20${tasks}`,
    `/${tasks}?v=${'9'.repeat(32)}`,
    `https://www.notion.so/${tasks}?v=${'9'.repeat(32)}&amp;pvs=21`,
  ];
  for (const endings of [['.csv'], ['_all.csv'], ['.csv', '_all.csv']])
    await planZipRows(
      {
        [home]: page(
          `<div id="${tasks}" class="collection-content"><h4 class="collection-title">Tasks</h4><a href="Home/Tasks%20${tasks}${endings.at(-1)}"><code>Tasks</code></a></div>`
        ),
        ...Object.fromEntries(
          endings.map((ending) => [
            `Home/Tasks ${tasks}${ending}`,
            'Name,State\nFirst,Open',
          ])
        ),
        [note]: page(
          hrefs
            .map((href, i) => `<p>See <a href="${href}">link ${i}</a> now</p>`)
            .join('') + `<p>See <a href="Home/Gone%20${gone}">gone</a> now</p>`
        ),
      },
      (summary, fetch, body) => {
        assert.equal(summary.databases, 1);
        assert.equal(summary.attachments, 0);
        const database = fetch(`Home/Tasks ${tasks}${endings[0]}`)!;
        const { blocks } = JSON.parse(body(fetch(note)!)) as {
          blocks: Record<
            string,
            {
              content?: {
                text?: string;
                marks?: { type: string; attrs?: { href?: string } }[];
              }[];
            }
          >;
        };
        const links = new Map(
          Object.values(blocks).flatMap(({ content }) =>
            (content ?? []).flatMap(({ text, marks }) => {
              const link = marks?.find(({ type }) => type === 'link');
              return link ? [[text, String(link.attrs?.href)] as const] : [];
            })
          )
        );
        for (const [i, href] of hrefs.entries())
          assert(links.get('link ' + i)?.includes(database.id), href);
        assert.equal(links.get('gone'), 'https://www.notion.so/' + gone);
      }
    );
});
