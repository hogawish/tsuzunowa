import assert from 'node:assert/strict';
import {
  mkdtemp,
  readdir,
  rm,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Zip from 'adm-zip';

import { withArchive } from './archive';

const limits = { maxEntries: 100, maxExpandedBytes: 1024 ** 2 };

/** An export shaped like Notion's: one ZIP holding one ZIP of pages. */
const wrappedExport = async (directory: string) => {
  const inner = new Zip();
  inner.addFile('page.html', Buffer.from('<p>page</p>'));
  const outer = new Zip();
  outer.addFile('Export-part-1.zip', inner.toBuffer());
  const path = join(directory, 'export.zip');
  await writeFile(path, outer.toBuffer());
  return path;
};

const read = (path: string, work: string) =>
  withArchive(path, work, limits, async (files) => {
    const file = files.get('page.html');
    assert.ok(file, 'the wrapped page should be readable');
    const chunks: Buffer[] = [];
    for await (const chunk of await file.stream()) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
  });

test('the parts written out of a wrapped export outlive the run', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'tsuzunowa-archive-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const path = await wrappedExport(work);

  assert.equal(await read(path, work), '<p>page</p>');
  // Writing these out again costs the better part of an hour on a real
  // export, and a resumed transfer needs the very same bytes.
  assert.deepEqual(await readdir(join(work, 'zip-parts')), ['0.zip']);
  const kept = await stat(join(work, 'zip-parts', '0.zip'));

  assert.equal(await read(path, work), '<p>page</p>');
  assert.equal((await stat(join(work, 'zip-parts', '0.zip'))).size, kept.size);
});

test('a part left half written is written again', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'tsuzunowa-archive-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const path = await wrappedExport(work);

  assert.equal(await read(path, work), '<p>page</p>');
  const part = join(work, 'zip-parts', '0.zip');
  const whole = (await stat(part)).size;
  // A run that was interrupted leaves a part of the wrong length behind.
  // Reusing it would read a truncated archive.
  await truncate(part, whole - 10);

  assert.equal(await read(path, work), '<p>page</p>');
  assert.equal((await stat(part)).size, whole);
});
