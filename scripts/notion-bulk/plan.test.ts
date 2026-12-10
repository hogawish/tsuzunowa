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
