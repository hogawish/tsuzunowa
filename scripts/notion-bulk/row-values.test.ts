import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Zip from 'adm-zip';

import { YDoc } from '@colanode/crdt';

import { withArchive } from './archive';
import {
  attributes,
  bodyMutations,
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';
import { buildPlan } from './plan';
import { assertSourceRoundTrip } from './testing-source-roundtrip';

test('four intake changes preserve an unclaimed row, property attachment and checkpoint replay', async (t) => {
  const output = await mkdtemp(join(tmpdir(), 'notion-row-values-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const path = 'Lost ' + 'a'.repeat(32) + '.html';
  const zip = new Zip();
  zip.addFile(
    path,
    Buffer.from(
      '<header><h1 class="page-title">Lost</h1><table class="properties">' +
        '<tr class="property-row property-row-select"><th>State</th><td><span class="selected-value">Waiting</span></td></tr>' +
        '<tr class="property-row property-row-file"><th>Files</th><td><span><a href="files/property.txt">property.txt</a></span></td></tr></table></header>' +
        '<div class="page-body"><nav class="table_of_contents">Contents</nav><aside class="callout block-color-blue_background" data-notion-callout><div><span class="icon" data-emoji="💡"></span></div><div>' +
        '<ul class="block-color-teal_background"><li><input type="checkbox" checked/><span><mark class="highlight-red">Task sentinel</mark></span><div><pre class="block-color-yellow_background"><code class="language-python">print(1)</code></pre></div></li></ul><p>Body sentinel</p></div></aside></div>'
    )
  );
  zip.addFile(
    'files/property.txt',
    Buffer.from('Property attachment sentinel')
  );
  const source = join(output, 'source.zip');
  zip.writeZip(source);
  await withCheckpoint(output, (db) =>
    withArchive(
      source,
      output,
      { maxEntries: 100, maxExpandedBytes: 1024 ** 2 },
      async (archive) => {
        const plan = await buildPlan(db, archive, 'Trial');
        assert.equal(plan.rowValuePages, 1);
        assert.equal(plan.databases, 0);
        assert.equal(plan.records, 0);
        assert.equal(plan.attachments, 1);
        assert(
          plan.warnings.some((warning) => warning.includes('table of contents'))
        );
        const row = db
          .prepare('SELECT * FROM nodes WHERE path=?')
          .get(path) as PlannedNode;
        assert.equal(attributes(row).type, 'page');
        const body = new YDoc();
        for (const mutation of bodyMutations(db, row.id))
          body.applyUpdate(mutation.data.data);
        const content = JSON.stringify(body.getObject());
        assert.equal(content.match(/Waiting/g)?.length, 1);
        assert.match(content, /Body sentinel/);
        assert.match(content, /"checked":true/);
        assert.match(content, /"language":"python"/);
        assert.match(content, /"blockBackground":"yellow"/);
        await assertSourceRoundTrip(db, archive, plan.rootId, false);
      }
    )
  );
});
