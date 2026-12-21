import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Zip from 'adm-zip';

import { fingerprintZip, withArchive } from './archive';
import {
  flushZipCache,
  identityOf,
  recordSourceHash,
  openZipCache,
  withZipCacheLock,
  ZIP_CACHE_FORMAT,
  type ZipCache,
} from './zip-cache';

const limits = { maxEntries: 100, maxExpandedBytes: 1024 ** 2 };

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

const read = (path: string, work: string, cache?: ZipCache) =>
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

const reusing = (directory: string, all = false) =>
  openZipCache(directory, { sourceHash: all, parts: true });

const temporary = async (t: { after: (f: () => unknown) => void }) => {
  const root = await mkdtemp(join(tmpdir(), 'tsuzunowa-zip-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

/** Each plan gets an output directory of its own, which does not exist yet. */
const nextPlan = (root: string, name: string) => join(root, 'plans', name);

const checksFile = (cache: string) => join(cache, 'zip-checks.json');

test('a plan reading into an output directory that does not exist yet keeps its checks', async (t) => {
  const root = await temporary(t);
  const cache = join(root, 'shared-cache');
  const path = await wrappedExport(root);

  // The output directory is made by the checkpoint, after the ZIP is read.
  // Nothing about the cache may depend on it being there.
  const first = await reusing(cache);
  assert.equal(await read(path, nextPlan(root, 'one'), first), '<p>page</p>');
  assert.deepEqual(first.skipped, { sourceHash: 0, parts: 0 });
  assert.ok(await stat(checksFile(cache)));
  await assert.rejects(stat(join(nextPlan(root, 'one'), 'zip-parts')));
});

test('a second plan in a new output directory takes the parts from the shared cache', async (t) => {
  const root = await temporary(t);
  const cache = join(root, 'shared-cache');
  const path = await wrappedExport(root);

  const first = await reusing(cache);
  await read(path, nextPlan(root, 'one'), first);
  const parts = join(cache, 'zip-parts', (await fingerprintZip(path)).sha256);
  assert.equal((await readdir(parts)).length, 1);

  const second = await reusing(cache);
  assert.equal(await read(path, nextPlan(root, 'two'), second), '<p>page</p>');
  assert.equal(second.skipped.parts, 1);
  // The source hash is a check of its own, and this run still made it.
  assert.equal(second.skipped.sourceHash, 0);

  const third = await reusing(cache, true);
  assert.equal(await read(path, nextPlan(root, 'three'), third), '<p>page</p>');
  assert.deepEqual(third.skipped, { sourceHash: 1, parts: 1 });
});

test('a cache that is not asked for reuse checks everything again', async (t) => {
  const root = await temporary(t);
  const cache = join(root, 'shared-cache');
  const path = await wrappedExport(root);

  const first = await reusing(cache, true);
  await read(path, nextPlan(root, 'one'), first);
  const plain = await openZipCache(cache, { sourceHash: false, parts: false });
  await read(path, nextPlan(root, 'two'), plain);
  assert.deepEqual(plain.skipped, { sourceHash: 0, parts: 0 });
});

test('a part replaced since it was recorded is extracted again', async (t) => {
  const root = await temporary(t);
  const cache = join(root, 'shared-cache');
  const path = await wrappedExport(root, '<p>AAA</p>');

  await read(path, nextPlan(root, 'one'), await reusing(cache));
  const directory = join(
    cache,
    'zip-parts',
    (await fingerprintZip(path)).sha256
  );
  const [name] = await readdir(directory);
  const part = join(directory, name!);
  const original = await readFile(part);
  const replacement = innerZip('<p>BBB</p>');
  assert.equal(replacement.length, original.length);
  // Same length, readable, and the recorded CRC-32 still describes the
  // entry. Only what the file system says about the file has moved.
  await writeFile(part, replacement);

  const second = await reusing(cache);
  assert.equal(await read(path, nextPlan(root, 'two'), second), '<p>AAA</p>');
  assert.equal(second.skipped.parts, 0);
  assert.deepEqual(await readFile(part), original);
});

test('a source replaced since its hash was recorded is hashed again', async (t) => {
  const root = await temporary(t);
  const cache = join(root, 'shared-cache');
  const path = await wrappedExport(root, '<p>AAA</p>');
  const first = await reusing(cache, true);
  const before = await fingerprintZip(path, undefined, first);

  await wrappedExport(root, '<p>BBB</p>');
  const second = await reusing(cache, true);
  const after = await fingerprintZip(path, undefined, second);
  assert.notEqual(after.sha256, before.sha256);
  assert.equal(second.skipped.sourceHash, 0);
});

test('a cache file of another format, or none at all, is simply made again', async (t) => {
  const root = await temporary(t);
  const cache = join(root, 'shared-cache');
  const path = await wrappedExport(root);
  await read(path, nextPlan(root, 'one'), await reusing(cache, true));
  const recorded = JSON.parse(await readFile(checksFile(cache), 'utf8')) as {
    format: number;
  };
  assert.equal(recorded.format, ZIP_CACHE_FORMAT);

  for (const damaged of [
    JSON.stringify({ ...recorded, format: ZIP_CACHE_FORMAT + 1 }),
    JSON.stringify({ sources: {}, parts: {} }),
    JSON.stringify([recorded]),
    '{ not json',
  ]) {
    await writeFile(checksFile(cache), damaged);
    const next = await reusing(cache, true);
    assert.equal(await read(path, nextPlan(root, 'two'), next), '<p>page</p>');
    assert.deepEqual(next.skipped, { sourceHash: 0, parts: 0 });
  }
});

test('a recorded part belongs to the ZIP it came out of, not to its name', async (t) => {
  const root = await temporary(t);
  const cache = join(root, 'shared-cache');
  const first = await wrappedExport(root, '<p>AAA</p>', 'first.zip');
  const second = await wrappedExport(root, '<p>BBB</p>', 'second.zip');

  await read(first, nextPlan(root, 'one'), await reusing(cache));
  await read(second, nextPlan(root, 'two'), await reusing(cache));
  const recorded = JSON.parse(await readFile(checksFile(cache), 'utf8')) as {
    parts: Record<string, unknown>;
  };
  const keys = Object.keys(recorded.parts);
  assert.equal(keys.length, 2);
  // Both wrappers hold one entry of the same name and the same length. The
  // fingerprint of the ZIP each came out of is what tells them apart.
  const fingerprints = new Set(keys.map((key) => key.split('/')[0]));
  assert.equal(fingerprints.size, 2);
  for (const path of [first, second]) {
    const { sha256 } = await fingerprintZip(path);
    assert.ok(fingerprints.has(sha256));
  }

  const again = await reusing(cache);
  assert.equal(await read(first, nextPlan(root, 'three'), again), '<p>AAA</p>');
  assert.equal(again.skipped.parts, 1);
});

test('a cache another live process holds is not written behind its back', async (t) => {
  const root = await temporary(t);
  const cache = join(root, 'shared-cache');
  const path = await wrappedExport(root);
  await openZipCache(cache, { sourceHash: false, parts: false });
  await writeFile(join(cache, 'zip-checks.lock'), String(process.pid) + '\n');

  await assert.rejects(
    read(path, nextPlan(root, 'one'), await reusing(cache)),
    /The ZIP cache is locked by process .* still running/
  );
  await assert.rejects(stat(checksFile(cache)));
});

test('simultaneous recoveries of a stale shared cache lock take turns', async (t) => {
  const root = await temporary(t);
  const directory = join(root, 'shared-cache');
  const cache = await openZipCache(directory, {
    sourceHash: false,
    parts: false,
  });
  const processFixture = spawn(process.execPath, ['-e', '']);
  await once(processFixture, 'exit');
  assert(processFixture.pid);
  await writeFile(
    join(directory, 'zip-checks.lock'),
    String(processFixture.pid) + '\n'
  );

  let active = 0;
  let peak = 0;
  const results = await Promise.allSettled(
    Array.from({ length: 24 }, () =>
      withZipCacheLock(cache, async () => {
        peak = Math.max(peak, ++active);
        await delay(40);
        --active;
      })
    )
  );
  assert.equal(
    results.filter((result) => result.status === 'fulfilled').length,
    24
  );
  assert.equal(peak, 1);
  await assert.rejects(stat(join(directory, 'zip-checks.lock')));
  assert((await stat(join(directory, 'zip-checks.guard.sqlite'))).isFile());
  await withZipCacheLock(cache, async () => assert.equal(active, 0));
});

test('simultaneous receipt flushes retain every source without discarding any waiter', async (t) => {
  const root = await temporary(t);
  const directory = join(root, 'shared-cache');
  const source = await wrappedExport(root);
  const identity = identityOf(await stat(source));
  const caches = await Promise.all(
    Array.from({ length: 12 }, () =>
      openZipCache(directory, { sourceHash: false, parts: false })
    )
  );
  for (const [i, cache] of caches.entries()) {
    recordSourceHash(
      cache,
      source + '.' + i,
      i.toString(16).padStart(64, '0'),
      identity
    );
  }
  await Promise.all(caches.map(flushZipCache));
  const written = JSON.parse(await readFile(checksFile(directory), 'utf8')) as {
    sources: Record<string, { path: string; sha256: string }>;
  };
  assert.equal(Object.keys(written.sources).length, caches.length);
  for (const [i] of caches.entries()) {
    assert(
      Object.values(written.sources).some(
        (receipt) =>
          receipt.path === source + '.' + i &&
          receipt.sha256 === i.toString(16).padStart(64, '0')
      )
    );
  }
});

test(
  'two independent cache writers wait for an active guard and preserve both receipts',
  { timeout: 15000 },
  async (t) => {
    const root = await temporary(t);
    const directory = join(root, 'shared-cache');
    const source = await wrappedExport(root);
    const cache = await openZipCache(directory, {
      sourceHash: false,
      parts: false,
    });
    const workerScript = `
import { stat } from 'node:fs/promises';
import { openZipCache, recordSourceHash, identityOf, flushZipCache } from ${JSON.stringify(new URL('./zip-cache.ts', import.meta.url).href)};
const [directory, source, index] = process.argv.slice(1);
const cache = await openZipCache(directory, {sourceHash:false, parts:false});
recordSourceHash(cache, source + '.' + index, index.padStart(64,'0'), identityOf(await stat(source)));
process.send('ready');
await new Promise(resolve => process.once('message', resolve));
await flushZipCache(cache);
process.disconnect();
`;
    const workers = [];
    await withZipCacheLock(cache, async () => {
      for (const i of ['1', '2']) {
        const child = spawn(
          process.execPath,
          [
            '--import',
            'tsx',
            '--input-type=module',
            '-e',
            workerScript,
            directory,
            source,
            i,
          ],
          { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }
        );
        const exited = once(child, 'exit');
        t.after(async () => {
          if (child.exitCode === null && child.signalCode === null)
            child.kill();
          await exited;
        });
        workers.push({
          child,
          exited,
          ready: Promise.race([
            once(child, 'message').then(([message]) => message),
            exited.then(([code]) => {
              throw Error('cache writer exited before ready: ' + code);
            }),
          ]),
        });
      }
      assert.deepEqual(
        await Promise.all(workers.map((worker) => worker.ready)),
        ['ready', 'ready']
      );
      for (const { child } of workers) child.send('start');
      await delay(300);
      for (const { child } of workers) assert.equal(child.exitCode, null);
      await assert.rejects(stat(checksFile(directory)));
    });
    const outcomes = await Promise.all(workers.map((worker) => worker.exited));
    assert.deepEqual(
      outcomes.map(([code]) => code),
      [0, 0]
    );
    const written = JSON.parse(await readFile(checksFile(directory), 'utf8'));
    assert.deepEqual(
      Object.values(written.sources)
        .map((receipt) => receipt.path)
        .sort(),
      [source + '.1', source + '.2']
    );
  }
);
