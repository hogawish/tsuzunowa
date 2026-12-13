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
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';
import { buildPlan } from './plan';

const limits = { maxEntries: 100, maxExpandedBytes: 1024 ** 2 };
const page = (body: string) => '<div class="page-body">' + body + '</div>';

async function planZipRows(
  files: Record<string, string>,
  check: (
    summary: Awaited<ReturnType<typeof buildPlan>>,
    fetch: (path: string) => PlannedNode | undefined,
    body: (node: PlannedNode) => string
  ) => void
) {
  const temporary = await mkdtemp(join(tmpdir(), 'tsuzunowa-notion-rows-'));
  try {
    const zip = new Zip();
    for (const [path, text] of Object.entries(files))
      zip.addFile(path, Buffer.from(text));
    const path = join(temporary, 'export.zip');
    zip.writeZip(path);
    await withCheckpoint(temporary, (db) =>
      withArchive(path, temporary, limits, async (archive) => {
        const summary = await buildPlan(
          db,
          archive,
          'workspaceid',
          'parentid',
          'Migration'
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
        check(summary, fetch, body);
      })
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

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
      assert(body(fetch('Index.html')!).includes('/workspaceid/' + install.id));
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
      assert.equal(home.parent_id, summary.rootId);
      assert.equal(team.parent_id, home.id);
      assert.equal(guide.parent_id, team.id);
      assert.equal(reference.parent_id, summary.rootId);
      assert(body(team).includes('/workspaceid/' + reference.id));
      for (const [name, digit] of [
        ['Unclear', '4'],
        ['Loop A', '5'],
        ['Loop B', '6'],
      ] as const)
        assert.equal(fetch(file(name, digit))!.parent_id, summary.rootId);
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
          warning.includes(
            '5 pages and databases will be placed directly under the import root'
          )
        )
      );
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
      assert.equal(summary.records, 8);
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
        '<p>Two rows in the folder claim this body</p>'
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
      assert.equal(attributes(fetch('Alpha/Repeat.html')!).type, 'page');
      assert.equal(attributes(fetch('Beta.csv#row-0')!).type, 'record');
      assert.equal(attributes(fetch('Conflicts.html#row-0')!).type, 'record');
      assert.equal(attributes(fetch('Conflicts/Setup.html')!).type, 'page');
      assert.equal(attributes(fetch('Flat setup.html')!).type, 'page');
      assert.equal(summary.records, 7);
      assert(
        summary.warnings.some((warning) => warning.includes('4 CSV rows'))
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
        const summary = await buildPlan(
          db,
          archive,
          'workspaceid',
          'parentid',
          'Migration'
        );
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
        assert(JSON.stringify(aBody).includes('/workspaceid/' + b.id));
        assert(JSON.stringify(bBody).includes('/workspaceid/' + a.id));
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
        const summary = await buildPlan(
          db,
          archive,
          'workspaceid',
          'parentid',
          'Migration',
          1024
        );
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
