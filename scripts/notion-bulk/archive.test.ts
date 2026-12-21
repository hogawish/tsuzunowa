import assert from 'node:assert/strict';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Zip from 'adm-zip';

import { archiveTiming, fingerprintZip, withArchive } from './archive';
import { openZipCache, type ZipCache } from './zip-cache';

const limits = { maxEntries: 100, maxExpandedBytes: 1024 ** 2 };

/** A cache in the run's own directory, allowed to answer for both checks. */
const reusing = (work: string) =>
  openZipCache(work, { sourceHash: true, parts: true });

/** A cache that records what it checks and reuses nothing. */
const recording = (work: string) =>
  openZipCache(work, { sourceHash: false, parts: false });

const innerZip = (body: string) => {
  const inner = new Zip();
  inner.addFile('page.html', Buffer.from(body));
  return inner.toBuffer();
};

/** An export shaped like Notion's: one ZIP holding one ZIP of pages. */
const wrappedExport = async (
  directory: string,
  body = '<p>page</p>',
  filename = 'export.zip'
) => {
  const outer = new Zip();
  outer.addFile('Export-part-1.zip', innerZip(body));
  const path = join(directory, filename);
  await writeFile(path, outer.toBuffer());
  return path;
};

const read = (
  path: string | Awaited<ReturnType<typeof fingerprintZip>>,
  work: string,
  cache?: ZipCache
) =>
  withArchive(
    path,
    work,
    limits,
    async (files) => {
      const file = files.get('page.html');
      assert.ok(file, 'the wrapped page should be readable');
      const chunks: Buffer[] = [];
      for await (const chunk of await file.stream()) chunks.push(chunk);
      return Buffer.concat(chunks).toString('utf8');
    },
    cache
  );

async function cachedPart(path: string, work: string) {
  const source = await fingerprintZip(path);
  const directory = join(work, 'zip-parts', source.sha256);
  const names = await readdir(directory);
  assert.equal(names.length, 1);
  assert.match(names[0]!, /^[a-f0-9]{64}\.zip$/);
  return join(directory, names[0]!);
}

test('the parts written out of a wrapped export outlive the run', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'tsuzunowa-archive-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const path = await wrappedExport(work);

  const source = await fingerprintZip(path);
  assert.equal(await read(source, work), '<p>page</p>');
  // Writing these out again costs the better part of an hour on a real
  // export, and a resumed transfer needs the very same bytes.
  assert.deepEqual(await readdir(join(work, 'zip-parts')), [source.sha256]);
  const part = await cachedPart(path, work);
  const stamp = new Date('2000-01-01T00:00:00Z');
  await utimes(part, stamp, stamp);
  const kept = await stat(part);

  assert.equal(await read(path, work), '<p>page</p>');
  assert.equal((await stat(part)).mtimeMs, kept.mtimeMs);
});

test('a part left half written is written again', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'tsuzunowa-archive-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const path = await wrappedExport(work);

  assert.equal(await read(path, work), '<p>page</p>');
  const part = await cachedPart(path, work);
  const whole = (await stat(part)).size;
  // A run that was interrupted leaves a part of the wrong length behind.
  // Reusing it would read a truncated archive.
  await truncate(part, whole - 10);

  assert.equal(await read(path, work), '<p>page</p>');
  assert.equal((await stat(part)).size, whole);
});

test('same-size wrapped parts from different source ZIPs never share a cache', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'tsuzunowa-archive-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const first = await wrappedExport(work, '<p>AAA</p>', 'first.zip');
  const second = await wrappedExport(work, '<p>BBB</p>', 'second.zip');

  // A failed first plan can leave parts without a completed plan binding.
  await assert.rejects(
    withArchive(first, work, limits, async () => {
      throw new Error('interrupted plan');
    }),
    /interrupted plan/
  );
  assert.equal(await read(second, work), '<p>BBB</p>');
  const firstPart = await cachedPart(first, work);
  const secondPart = await cachedPart(second, work);
  assert.notEqual(firstPart, secondPart);
  assert.equal((await stat(firstPart)).size, (await stat(secondPart)).size);
  assert.equal(await read(first, work), '<p>AAA</p>');
});

test('an incorrect but equally sized and readable part is extracted again', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'tsuzunowa-archive-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const path = await wrappedExport(work, '<p>AAA</p>');
  assert.equal(await read(path, work), '<p>AAA</p>');
  const part = await cachedPart(path, work);
  const original = await readFile(part);
  const replacement = innerZip('<p>BBB</p>');
  assert.equal(replacement.length, original.length);
  await writeFile(part, replacement);

  assert.equal(await read(path, work), '<p>AAA</p>');
  assert.deepEqual(await readFile(part), original);
});

test('a partial extraction is discarded before resuming', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'tsuzunowa-archive-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const path = await wrappedExport(work);
  assert.equal(await read(path, work), '<p>page</p>');
  const part = await cachedPart(path, work);
  const expected = await readFile(part);
  await rm(part);
  await writeFile(part + '.partial', expected.subarray(0, 10));

  assert.equal(await read(path, work), '<p>page</p>');
  assert.deepEqual(await readFile(part), expected);
  assert.equal(await cachedPart(path, work), part);
});

test('nested wrappers with the same entry name retain distinct cached parts', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'tsuzunowa-archive-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const outer = new Zip();
  for (const name of ['first', 'second']) {
    const leaf = new Zip();
    leaf.addFile(name + '.html', Buffer.from(name));
    const wrapper = new Zip();
    wrapper.addFile('part.zip', leaf.toBuffer());
    outer.addFile(name + '.zip', wrapper.toBuffer());
  }
  const path = join(work, 'nested.zip');
  await writeFile(path, outer.toBuffer());
  const source = await fingerprintZip(path);
  const directory = join(work, 'zip-parts', source.sha256);

  const readAll = () =>
    withArchive(source, work, limits, async (files) => {
      const entries: Record<string, string> = {};
      for (const [name, file] of files) {
        const chunks: Buffer[] = [];
        for await (const chunk of await file.stream()) chunks.push(chunk);
        entries[name] = Buffer.concat(chunks).toString('utf8');
      }
      return entries;
    });
  const expected = { 'first.html': 'first', 'second.html': 'second' };
  assert.deepEqual(await readAll(), expected);
  assert.equal((await readdir(directory)).length, 4);
  assert.deepEqual(await readAll(), expected);
});

test('an archive changed after its fingerprint was computed is rejected', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'tsuzunowa-archive-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const path = await wrappedExport(work, '<p>AAA</p>');
  const source = await fingerprintZip(path);
  assert.equal(await read(source, work), '<p>AAA</p>');
  await wrappedExport(work, '<p>BBB</p>');
  const stamp = new Date('2000-01-01T00:00:00Z');
  await utimes(path, stamp, stamp);

  await assert.rejects(read(source, work), /The ZIP changed/);
  assert.equal(await read(path, work), '<p>BBB</p>');
});

test('saved checks are not taken again, and are only saved when asked for', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'tsuzunowa-archive-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const path = await wrappedExport(work, '<p>AAA</p>');
  const checks = join(work, 'zip-checks.json');

  // A run with no cache at all leaves nothing behind to trust.
  assert.equal(await read(path, work), '<p>AAA</p>');
  assert.equal(
    await readFile(checks, 'utf8').catch(() => undefined),
    undefined
  );

  assert.equal(await read(path, work, await reusing(work)), '<p>AAA</p>');
  const saved = JSON.parse(await readFile(checks, 'utf8')) as {
    sources: Record<string, { path: string; sha256: string }>;
    parts: Record<string, { crc32: number }>;
  };
  const source = Object.values(saved.sources)[0]!;
  assert.equal(source.path, path);
  assert.equal(source.sha256, (await fingerprintZip(path)).sha256);
  assert.equal(Object.keys(saved.parts).length, 1);

  // What the saved checks buy, and what they cost: the part is taken on
  // the file system's word, so bytes swapped underneath it are read as
  // they are. Without the checks the same part is read and rejected.
  const part = await cachedPart(path, work);
  const original = await readFile(part);
  const replacement = innerZip('<p>BBB</p>');
  assert.equal(replacement.length, original.length);
  await writeFile(part, replacement);
  const swapped = await stat(part);
  const name = Object.keys(saved.parts)[0]!;
  saved.parts[name] = {
    ...saved.parts[name]!,
    size: swapped.size,
    mtimeMs: swapped.mtimeMs,
    ctimeMs: swapped.ctimeMs,
    birthtimeMs: swapped.birthtimeMs,
    ino: swapped.ino,
    dev: swapped.dev,
  };
  await writeFile(checks, JSON.stringify(saved));

  assert.equal(await read(path, work, await reusing(work)), '<p>BBB</p>');
  assert.equal(await read(path, work), '<p>AAA</p>');
});

test('a source or part that moved is checked again despite saved checks', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'tsuzunowa-archive-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const path = await wrappedExport(work, '<p>AAA</p>');
  const checks = join(work, 'zip-checks.json');

  assert.equal(await read(path, work, await reusing(work)), '<p>AAA</p>');
  const saved = JSON.parse(await readFile(checks, 'utf8')) as {
    sources: Record<string, { sha256: string }>;
  };
  const first = Object.values(saved.sources)[0]!;
  const part = await cachedPart(path, work);

  // A part of the wrong length is written out again, saved checks or not.
  const whole = (await stat(part)).size;
  await truncate(part, whole - 10);
  assert.equal(await read(path, work, await reusing(work)), '<p>AAA</p>');
  assert.equal((await stat(part)).size, whole);

  // A source of a different size is hashed again.
  await writeFile(path, Buffer.concat([await readFile(path), Buffer.of(0)]));
  const second = await fingerprintZip(path, undefined, await reusing(work));
  assert.notEqual(second.sha256, first.sha256);
  assert.equal(second.sha256, (await fingerprintZip(path)).sha256);
});

test('archive timing distinguishes checks, extraction, and receipt reuse', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'tsuzunowa-archive-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const path = await wrappedExport(work);
  const source = await stat(path);
  const first = archiveTiming();
  await withArchive(
    path,
    work,
    limits,
    async () => 'read',
    await reusing(work),
    first
  );
  assert.equal(first.hash.taken, true);
  assert.equal(first.hash.bytes, source.size);
  assert.equal(first.open.entries, 1);
  assert.equal(first.partsWritten.count, 1);
  assert.equal(first.partsKept.count, 0);
  assert.equal(first.partsReused.count, 0);

  const reused = archiveTiming();
  await withArchive(
    path,
    work,
    limits,
    async () => 'read',
    await reusing(work),
    reused
  );
  assert.equal(reused.hash.taken, false);
  assert.equal(reused.hash.reused, true);
  assert.equal(reused.hash.bytes, 0);
  assert.equal(reused.partsKept.count, 0);
  assert.equal(reused.partsReused.count, 1);
  assert.equal(reused.partsReused.bytesAvoided, first.partsWritten.bytes);

  const strict = archiveTiming();
  await withArchive(
    path,
    work,
    limits,
    async () => 'read',
    await recording(work),
    strict
  );
  assert.equal(strict.hash.taken, true);
  assert.equal(strict.partsKept.count, 1);
  assert.equal(strict.partsWritten.count, 0);
  assert.equal(strict.partsKept.bytes, first.partsWritten.bytes);
  assert.equal(strict.partsReused.count, 0);

  const given = archiveTiming();
  await withArchive(
    await fingerprintZip(path),
    work,
    limits,
    async () => '',
    undefined,
    given
  );
  assert.equal(given.hash.taken, false);
  assert.equal(given.hash.ms, 0);
});
