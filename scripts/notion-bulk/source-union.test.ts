import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import Zip from 'adm-zip';

import { fingerprintZip } from './archive';
import { sourcePrefix, withArchiveSet } from './archive-set';
import { buildSourceUnion, sameArchiveSource } from './source-union';
const limits = { maxEntries: 100, maxExpandedBytes: 1024 ** 2 };
const own = 'a'.repeat(32),
  row = 'b'.repeat(32),
  other = 'c'.repeat(32);
const page = (body: string) =>
  '<h1 class="page-title">Same title</h1><div class="page-body">' +
  body +
  '</div>';
async function sources(
  t: TestContext,
  parts: Record<string, string>[],
  run: Parameters<typeof withArchiveSet>[3]
) {
  const directory = await mkdtemp(join(tmpdir(), 'notion-source-identity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const inputs = [];
  for (const [index, files] of parts.entries()) {
    const zip = new Zip();
    for (const [path, text] of Object.entries(files))
      zip.addFile(path, Buffer.from(text));
    // Of one time, so that no version counts as the later one.
    for (const entry of zip.getEntries())
      entry.header.time = new Date(2026, 0, 1);
    const path = join(directory, index + '.zip');
    zip.writeZip(path);
    inputs.push(await fingerprintZip(path));
  }
  return withArchiveSet(inputs, directory, limits, run);
}
test('duplicate pages normalize local media paths but compare referenced bytes', async (t) => {
  for (const same of [true, false])
    await t.test(String(same), async (t) =>
      sources(
        t,
        [
          {
            ['Doc ' + own + '.html']: page('<p>Kept</p><img src="photo.png">'),
            'photo.png': 'first',
          },
          {
            ['Folder/Doc ' + own + '.html']: page(
              '<p>Kept</p><img src="../photo.png">'
            ),
            'photo.png': same ? 'first' : 'changed',
          },
        ],
        async (files) => {
          const result = await buildSourceUnion(files);
          assert.equal(result.aliases.size, same ? 1 : 0);
          assert.equal(result.conflicts.length, same ? 0 : 1);
          if (!same)
            assert.equal(result.conflicts[0]!.reason, 'reference-conflict');
        }
      )
    );
});
test('duplicate DB/row representations coalesce; ID-less names never do', async (t) =>
  sources(
    t,
    Array.from({ length: 2 }, (_, index) => ({
      ['Tasks ' + own + '.csv']: 'Name,State\nTwin,Ready',
      ['Tasks ' + own + '.html']: page('<p>Database body</p>'),
      ['Tasks ' + own + '/Twin ' + row + '.html']:
        '<table class="properties"></table>' + page('<p>Original row</p>'),
      'Independent.html': page('<p>Unidentified</p>'),
      ['unique-' + index + '.png']: 'unique bytes',
    })),
    async (files) => {
      const result = await buildSourceUnion(files);
      assert.equal(result.aliases.size, 3);
      assert.deepEqual(result.conflicts, []);
      assert(
        ![...result.aliases.keys()].some((key) =>
          key.endsWith('Independent.html')
        )
      );
    }
  ));
test('different CSV values and different proven record owners are held', async (t) => {
  await sources(
    t,
    [
      { ['Tasks ' + own + '.csv']: 'Name,State\nTwin,Ready' },
      { ['Tasks ' + own + '.csv']: 'Name,State\nTwin,Changed' },
    ],
    async (files) => {
      assert.equal(
        (await buildSourceUnion(files)).conflicts[0]!.reason,
        'content-conflict'
      );
    }
  );
  await sources(
    t,
    [own, other].map((db) => ({
      ['Tasks ' + db + '.csv']: 'Name,State\nTwin,Ready',
      ['Tasks ' + db + '/Twin ' + row + '.html']:
        '<table class="properties"></table>' + page('<p>Same body</p>'),
    })),
    async (files) => {
      const result = await buildSourceUnion(files);
      assert.equal(result.conflicts[0]!.reason, 'row-owner-conflict');
      assert.equal(result.held.size, 2);
    }
  );
});
test('actual parent contradictions are not silently replaced and source paths cannot escape to another ZIP', async (t) =>
  sources(
    t,
    [
      {
        ['Parent ' + other + '.html']: page('<p>Parent</p>'),
        ['Parent ' + other + '/Child ' + own + '.html']: page('<p>Child</p>'),
      },
      { ['Child ' + own + '.html']: page('<p>Child</p>') },
    ],
    async (files) => {
      const result = await buildSourceUnion(
        files,
        new Map([[own, { parent: null, kind: 'page' }]])
      );
      assert.equal(result.conflicts[0]!.reason, 'parent-conflict');
      const [a, b] = [
        ...new Set([...files.values()].map((entry) => entry.origin!.source)),
      ];
      const first = [...files.keys()].find((path) =>
        path.startsWith(sourcePrefix(a!))
      )!;
      const second = [...files.keys()].find((path) =>
        path.startsWith(sourcePrefix(b!))
      )!;
      assert.equal(sameArchiveSource(files, first, second), false);
    }
  ));

test('explicit CSV row IDs with two owning databases are held even for a single flat body', async (t) =>
  sources(
    t,
    [
      {
        ['Tasks ' + own + '.csv']: 'Name,Body page\nTwin,Row ' + row + '.html',
        ['Row ' + row + '.html']: page('<p>Original</p>'),
      },
      {
        ['Tasks ' + other + '.csv']:
          'Name,Body page\nTwin,Row ' + row + '.html',
      },
    ],
    async (files) => {
      const result = await buildSourceUnion(files);
      assert.equal(result.conflicts[0]!.id, row);
      assert.equal(result.conflicts[0]!.reason, 'row-owner-conflict');
      assert.equal(result.conflicts[0]!.owners?.length, 2);
    }
  ));

test('same-named media swapped between body positions are conflicting references', async (t) =>
  sources(
    t,
    [false, true].map((swapped) => ({
      ['Doc ' + own + '.html']: page(
        '<p>Before</p><img src="one/photo.png"><p>After</p><img src="two/photo.png">'
      ),
      'one/photo.png': swapped ? 'orange bytes' : 'blue bytes',
      'two/photo.png': swapped ? 'blue bytes' : 'orange bytes',
    })),
    async (files) => {
      const result = await buildSourceUnion(files);
      assert.equal(result.aliases.size, 0);
      assert.equal(result.conflicts[0]!.reason, 'reference-conflict');
    }
  ));
