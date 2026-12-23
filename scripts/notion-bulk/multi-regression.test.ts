import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import Zip from 'adm-zip';

import { fingerprintZip } from './archive';
import { withArchiveSet } from './archive-set';
import { attributes, withCheckpoint, type PlannedNode } from './checkpoint';
import { buildPlan } from './plan';
import { buildSourceUnion } from './source-union';

const P = 'a'.repeat(32),
  C = 'b'.repeat(32),
  D = 'c'.repeat(32),
  R = 'd'.repeat(32);
const page = (body: string) => '<div class="page-body">' + body + '</div>';
async function planSources(
  t: TestContext,
  sources: Record<string, string>[],
  check: (
    nodes: PlannedNode[],
    summary: Awaited<ReturnType<typeof buildPlan>>
  ) => void
) {
  const output = await mkdtemp(join(tmpdir(), 'notion-multi-regression-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const inputs = [];
  for (const [index, files] of sources.entries()) {
    const zip = new Zip();
    for (const [path, text] of Object.entries(files))
      zip.addFile(path, Buffer.from(text));
    const path = join(output, index + '.zip');
    zip.writeZip(path);
    inputs.push(await fingerprintZip(path));
  }
  // Both configuration orders must produce the same semantic result.
  for (const ordered of [inputs, [...inputs].reverse()]) {
    await withCheckpoint(
      join(output, ordered === inputs ? 'forward' : 'reverse'),
      (db) =>
        withArchiveSet(
          ordered,
          output,
          { maxEntries: 100, maxExpandedBytes: 1024 ** 2 },
          async (archive) => {
            const union = await buildSourceUnion(archive);
            const summary = await buildPlan(
              db,
              archive,
              'Regression',
              undefined,
              undefined,
              false,
              undefined,
              union
            );
            check(
              db.prepare('SELECT * FROM nodes').all() as PlannedNode[],
              summary
            );
          }
        )
    );
  }
}

test('attachments of excluded duplicate pages remain files, including CSV, HTML and Markdown', async (t) => {
  const files = {
    ['Page ' + P + '.html']: page(
      ['data.csv', 'report.html', 'notes.md']
        .map(
          (file) =>
            '<figure class="file"><a href="' +
            file +
            '">' +
            file +
            '</a></figure>'
        )
        .join('')
    ),
    'data.csv': 'Name\nAttached row',
    'report.html': page('<p>Attached report</p>'),
    'notes.md': '# Attached notes',
  };
  await planSources(
    t,
    [files, { ...files, 'unused.txt': 'different ZIP fingerprint' }],
    (nodes, summary) => {
      assert.deepEqual(summary.sourceConflicts, []);
      assert.equal(summary.databases, 0);
      assert.equal(summary.records, 0);
      assert.equal(summary.pages, 1);
      assert.equal(summary.attachments, 3);
      assert.equal(
        nodes.filter((node) => attributes(node).type === 'file').length,
        3
      );
    }
  );
});

test('source-local visible CSV wins over its _all sibling before ID union, with and without IDs', async (t) => {
  for (const stem of ['Tasks', 'Tasks ' + D])
    await t.test(stem, (t) =>
      planSources(
        t,
        [
          {
            [stem + '.csv']: 'Name\nVisible',
            [stem + '_all.csv']: 'Name,Extra\nHidden,Elsewhere',
          },
          { ['Other ' + P + '.html']: page('<p>Unrelated</p>') },
        ],
        (nodes, summary) => {
          assert.deepEqual(summary.sourceConflicts, []);
          assert.equal(summary.databases, 1);
          assert.equal(summary.records, 1);
          const record = nodes.find(
            (node) => attributes(node).type === 'record'
          )!;
          assert.equal(
            (attributes(record) as { name: string }).name,
            'Visible'
          );
        }
      )
    );
});

test('nested duplicate copies preserve folder parent and row ownership without harvest', async (t) => {
  const row =
    '<table class="properties"></table>' + page('<p>Original row body</p>');
  await planSources(
    t,
    [
      {
        ['Parent ' + P + '.html']: page('<p>Parent</p>'),
        ['Parent ' + P + '/Child ' + C + '.html']: page('<p>Child</p>'),
        ['Tasks ' + D + '.csv']: 'Name\nRow',
        ['Tasks ' + D + '/Row ' + R + '.html']: row,
      },
      {
        ['Child ' + C + '.html']: page('<p>Child</p>'),
        ['Row ' + R + '.html']: row,
      },
    ],
    (nodes, summary) => {
      assert.deepEqual(summary.sourceConflicts, []);
      const bySource = (id: string) =>
        nodes.find((node) => attributes(node).metadata?.['notion.id'] === id)!;
      assert.equal(bySource(C).parent_id, bySource(P).id);
      assert.equal(bySource(R).parent_id, bySource(D).id);
      assert.equal(attributes(bySource(R)).type, 'record');
      assert.equal(summary.records, 1);
      assert.equal(summary.unclaimedRowPages, 0);
    }
  );
});

test('a sole _all CSV keeps its source database name and can merge with the same visible snapshot', async (t) => {
  for (const duplicated of [false, true])
    await t.test(String(duplicated), (t) =>
      planSources(
        t,
        [
          { ['Tasks ' + D + '_all.csv']: 'Name\nRow' },
          duplicated
            ? { ['Tasks ' + D + '.csv']: 'Name\nRow' }
            : { ['Other ' + P + '.html']: page('<p>Other</p>') },
        ],
        (nodes, summary) => {
          assert.deepEqual(summary.sourceConflicts, []);
          assert.equal(summary.databases, 1);
          assert.equal(summary.records, 1);
          const db = nodes.find(
            (node) => attributes(node).type === 'database'
          )!;
          assert.equal((attributes(db) as { name: string }).name, 'Tasks');
        }
      )
    );
});
