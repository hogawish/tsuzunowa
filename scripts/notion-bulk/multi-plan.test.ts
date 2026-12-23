import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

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
import { buildPlan, type NotionParent } from './plan';
import { buildSourceUnion } from './source-union';
const P = '1'.repeat(32),
  C = '2'.repeat(32),
  D = '3'.repeat(32),
  R = '4'.repeat(32),
  S = '5'.repeat(32);
const page = (title: string, content: string) =>
  '<h1 class="page-title">' +
  title +
  '</h1><div class="page-body">' +
  content +
  '</div>';
const rowBody = (image: string) =>
  '<table class="properties"><tr class="property-row-select"><th>State</th><td><span class="selected-value">Ready</span></td></tr></table>' +
  page('Row', '<p>Original row sentinel</p><img src="' + image + '">');
const linked =
  '<div id="' +
  D +
  '"><table class="collection-content"><caption>Selected tasks</caption><tr><th>Name</th><th>State</th></tr><tr id="' +
  R +
  '"><td><a href="Row ' +
  R +
  '.html">Row</a></td><td>Ready</td></tr></table></div>';
const limits = { maxEntries: 100, maxExpandedBytes: 1024 ** 2 };

test('canonical multi-ZIP plan shares its real DB/record, source parent hierarchy and local asset context', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'notion-multi-plan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const csv =
    'Name,State,Body page\nRow,Ready,Tasks ' + D + '/Row ' + R + '.html';
  const parts = [
    {
      ['Parent ' + P + '.html']: page(
        'Parent',
        '<p>Parent sentinel</p><div class="page-link-to-page"><a href="Child ' +
          C +
          '.html">Child</a></div>'
      ),
      ['Parent ' + P + '/Tasks ' + D + '.csv']: csv,
      ['Parent ' + P + '/Tasks ' + D + '/Row ' + R + '.html']:
        rowBody('../../row.png'),
      'row.png': 'same original media bytes',
    },
    {
      ['Child ' + C + '.html']: page('Child', '<p>Child sentinel</p>'),
      ['Tasks ' + D + '.csv']: csv,
      ['Tasks ' + D + '.html']: page('Tasks', linked),
      ['Row ' + R + '.html']: rowBody('row.png'),
      ['Dashboard ' + S + '.html']: page(
        'Dashboard',
        '<p>Dashboard sentinel</p>' + linked
      ),
      'row.png': 'same original media bytes',
    },
  ];
  const inputs = [];
  for (const [index, files] of parts.entries()) {
    const zip = new Zip();
    for (const [path, text] of Object.entries(files))
      zip.addFile(path, Buffer.from(text));
    const path = join(directory, index + '.zip');
    zip.writeZip(path);
    inputs.push(await fingerprintZip(path));
  }
  const parents = new Map<string, NotionParent>([
    [P, { parent: null, kind: 'page' }],
    [C, { parent: P, kind: 'page' }],
    [D, { parent: P, kind: 'page' }],
    [R, { parent: D, kind: 'database' }],
    [S, { parent: P, kind: 'page' }],
  ]);
  await withCheckpoint(directory, (db) =>
    withArchiveSet(inputs, directory, limits, async (archive) => {
      const union = await buildSourceUnion(archive, parents);
      assert.deepEqual(union.conflicts, []);
      const plan = await buildPlan(
        db,
        archive,
        'Multiple source ZIPs',
        undefined,
        parents,
        false,
        undefined,
        union
      );
      const nodes = db.prepare('SELECT * FROM nodes').all() as PlannedNode[];
      const bySource = (source: string) =>
        nodes.filter(
          (node) => attributes(node).metadata?.['notion.id'] === source
        );
      for (const id of [P, C, D, R, S])
        assert.equal(bySource(id).length, 1, id);
      const parent = bySource(P)[0]!,
        child = bySource(C)[0]!,
        database = bySource(D)[0]!,
        record = bySource(R)[0]!,
        dashboard = bySource(S)[0]!;
      assert.equal(attributes(database).type, 'database');
      assert.equal(attributes(record).type, 'record');
      assert.equal(child.parent_id, parent.id);
      assert.equal(database.parent_id, parent.id);
      assert.equal(record.parent_id, database.id);
      assert.equal(dashboard.parent_id, parent.id);
      assert.equal(plan.databases, 1);
      assert.equal(plan.records, 1);
      assert.equal(plan.attachments, 1);
      assert.equal(plan.linkedDatabaseViews, 1);
      const body = (node: PlannedNode) =>
        JSON.stringify(
          new YDoc(
            [...bodyMutations(db, node.id)].map(({ data }) => data.data)
          ).getObject()
        );
      assert.match(body(record), /Original row sentinel/);
      assert.match(body(child), /Child sentinel/);
      assert(body(parent).includes(child.id));
      assert(body(dashboard).includes(database.id));
      assert.equal(plan.sourceAliases, 2);
    })
  );
});
