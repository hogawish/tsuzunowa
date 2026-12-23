import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Zip from 'adm-zip';

import { documentText, fingerprintZip } from './archive';
import { archiveSetHash, sourcePrefix, withArchiveSet } from './archive-set';
const limits = { maxEntries: 100, maxExpandedBytes: 1024 ** 2 };

test('source sets retain identical paths in separate contexts and detached streams survive inventory closure', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'notion-source-set-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sources = [];
  for (const [index, text] of ['first source', 'second source'].entries()) {
    const zip = new Zip();
    zip.addFile('Page.html', Buffer.from(text));
    zip.addFile('photo.png', Buffer.from('image-' + index));
    const path = join(directory, index + '.zip');
    zip.writeZip(path);
    sources.push(await fingerprintZip(path));
  }
  const first = await withArchiveSet(
    sources,
    directory,
    limits,
    async (files) => {
      assert.equal(files.size, 4);
      for (const [index, source] of sources.entries()) {
        const entry = files.get(sourcePrefix(source.sha256) + 'Page.html')!;
        assert.deepEqual(entry.origin, {
          source: source.sha256,
          path: 'Page.html',
        });
        assert.equal(
          await documentText(entry),
          index ? 'second source' : 'first source'
        );
        // Multiple reads can reopen the same file without retaining every source ZIP.
        assert.equal(
          await documentText(entry),
          index ? 'second source' : 'first source'
        );
      }
      return [...files.keys()];
    }
  );
  const reversed = await withArchiveSet(
    [...sources].reverse(),
    directory,
    limits,
    async (files) => [...files.keys()]
  );
  assert.deepEqual(reversed, first);
  assert.equal(
    archiveSetHash(
      sources.map((source) => ({ ...source, size: source.identity.size }))
    ),
    archiveSetHash(
      [...sources]
        .reverse()
        .map((source) => ({ ...source, size: source.identity.size }))
    )
  );
});
test('identical ZIP aliases share inventory while every configured source is checked', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'notion-source-alias-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const zip = new Zip();
  zip.addFile('Page.html', Buffer.from('same'));
  const a = join(directory, 'a.zip'),
    b = join(directory, 'b.zip');
  zip.writeZip(a);
  zip.writeZip(b);
  const sources = await Promise.all([fingerprintZip(a), fingerprintZip(b)]);
  assert.equal(sources[0]!.sha256, sources[1]!.sha256);
  await withArchiveSet(sources, directory, limits, async (files) =>
    assert.equal(files.size, 1)
  );
  await writeFile(b, 'changed input');
  await assert.rejects(
    () => withArchiveSet(sources, directory, limits, async () => {}),
    /changed/
  );
});
test('entry and expanded-byte limits apply to the entire set', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'notion-source-limit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sources = [];
  for (let index = 0; index < 2; index++) {
    const zip = new Zip();
    zip.addFile('Page.html', Buffer.from('source-' + index));
    const path = join(directory, index + '.zip');
    zip.writeZip(path);
    sources.push(await fingerprintZip(path));
  }
  await assert.rejects(
    () =>
      withArchiveSet(
        sources,
        directory,
        { ...limits, maxEntries: 1 },
        async () => {}
      ),
    /limit/
  );
  await assert.rejects(
    () =>
      withArchiveSet(
        sources,
        directory,
        { ...limits, maxExpandedBytes: 10 },
        async () => {}
      ),
    /limit/
  );
});
