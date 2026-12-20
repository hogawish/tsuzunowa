import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, type Stats } from 'node:fs';
import { lstat, mkdir, rename, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';

import { archivePath } from '../../packages/ui/src/lib/notion-import-html';

type ZipEntry = {
  fileName: string;
  uncompressedSize: number;
  crc32: number;
  externalFileAttributes: number;
  generalPurposeBitFlag: number;
};

type Zip = {
  eachEntry(): AsyncIterable<ZipEntry>;
  openReadStreamPromise(entry: ZipEntry): Promise<Readable>;
  close(): void;
};

const yauzl = createRequire(import.meta.url)('yauzl') as {
  openPromise(
    path: string,
    options: { autoClose: boolean; strictFileNames: boolean }
  ): Promise<Zip>;
};

export const MiB = 1024 ** 2;

export async function sha256(stream: AsyncIterable<Buffer>) {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

export function zipHash(path: string) {
  return sha256(createReadStream(path));
}

/**
 * Where a run's archive time went. The three stages run one after the
 * other, so they add up; within `open`, verifying and writing out parts
 * are part of that same figure, not extra to it. Bytes are the bytes the
 * stage had to read or write, which is what the time is paid for.
 */
export type ArchiveTiming = {
  hash: { ms: number; bytes: number; taken: boolean };
  open: { ms: number; entries: number };
  partsKept: { ms: number; count: number; bytes: number };
  partsWritten: { ms: number; count: number; bytes: number };
};

export const archiveTiming = (): ArchiveTiming => ({
  hash: { ms: 0, bytes: 0, taken: false },
  open: { ms: 0, entries: 0 },
  partsKept: { ms: 0, count: 0, bytes: 0 },
  partsWritten: { ms: 0, count: 0, bytes: 0 },
});

async function timed<T>(run: () => Promise<T>) {
  const started = performance.now();
  const value = await run();
  return { value, ms: performance.now() - started };
}

export type FingerprintedZip = {
  path: string;
  sha256: string;
  identity: Stats;
};

// An unverified wrapper may only reference existing, CRC-checked parts.
export type PendingZip = Omit<FingerprintedZip, 'sha256'> & {
  expectedSha256: string;
};

async function assertUnchanged(source: FingerprintedZip | PendingZip) {
  const before = source.identity;
  const after = await stat(source.path);
  assert(
    before.size === after.size &&
      before.mtimeMs === after.mtimeMs &&
      before.ctimeMs === after.ctimeMs &&
      before.ino === after.ino &&
      before.dev === after.dev,
    'The ZIP changed while being read.'
  );
}

export async function fingerprintZip(
  path: string,
  identity?: Stats,
  timing?: ArchiveTiming
) {
  const before = identity ?? (await stat(path));
  assert(before.isFile(), 'ZIP must be a regular file.');
  const hashed = await timed(() => zipHash(path));
  if (timing)
    timing.hash = { ms: hashed.ms, bytes: before.size, taken: true };
  const source = { path, sha256: hashed.value, identity: before };
  await assertUnchanged(source);
  return source;
}

async function cacheDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  assert((await lstat(path)).isDirectory(), 'Invalid ZIP cache directory.');
}

async function validPart(path: string, entry: ZipEntry) {
  const kept = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!kept?.isFile() || kept.size !== entry.uncompressedSize) return false;

  let checksum = 0;
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    checksum = crc32(chunk, checksum);
    bytes += chunk.length;
  }
  return bytes === entry.uncompressedSize && checksum === entry.crc32;
}

async function extractPart(
  zip: Zip,
  entry: ZipEntry,
  part: string,
  timing?: ArchiveTiming
) {
  // Only publish a complete part. The run's checkpoint lock excludes other
  // writers; a forced stop may leave a partial file for the next run to remove.
  const partial = part + '.partial';
  await rm(partial, { force: true });
  const kept = await timed(() => validPart(part, entry));
  if (timing) {
    timing.partsKept.ms += kept.ms;
    if (kept.value) {
      timing.partsKept.count += 1;
      timing.partsKept.bytes += entry.uncompressedSize;
    }
  }
  if (kept.value) return;
  const writingStarted = performance.now();
  let checksum = 0;
  let bytes = 0;
  const integrity = new Transform({
    transform(chunk: Buffer, _, callback) {
      checksum = crc32(chunk, checksum);
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      await zip.openReadStreamPromise(entry),
      integrity,
      createWriteStream(partial, { flags: 'wx', mode: 0o600 })
    );
    assert(
      bytes === entry.uncompressedSize && checksum === entry.crc32,
      'ZIP part failed its integrity check: ' + entry.fileName
    );
    await rename(partial, part);
    if (timing) {
      timing.partsWritten.ms += performance.now() - writingStarted;
      timing.partsWritten.count += 1;
      timing.partsWritten.bytes += entry.uncompressedSize;
    }
  } finally {
    await rm(partial, { force: true });
  }
}

export async function withArchive<T>(
  input: string | FingerprintedZip | PendingZip,
  workDirectory: string,
  limits: { maxEntries: number; maxExpandedBytes: number },
  run: (files: ReadonlyMap<string, ArchiveFile>) => Promise<T>,
  timing?: ArchiveTiming
): Promise<T> {
  const source =
    typeof input === 'string' ? await fingerprintZip(input, undefined, timing) : input;
  const openingStarted = performance.now();
  const cacheOnly = 'expectedSha256' in source;
  const cacheKey = cacheOnly ? source.expectedSha256 : source.sha256;
  assert(/^[a-f0-9]{64}$/.test(cacheKey), 'Invalid ZIP fingerprint.');
  await assertUnchanged(source);
  const files = new Map<string, ArchiveFile>();
  const archives: Zip[] = [];
  let scratch: string | undefined;
  let count = 0;
  let expanded = 0;

  async function visit(file: string, ancestry: string[]) {
    if (ancestry.length > 3)
      throw new Error('ZIP wrapper nesting exceeds 3 levels.');
    const zip = await yauzl.openPromise(file, {
      autoClose: false,
      strictFileNames: true,
    });
    archives.push(zip);
    const entries = new Map<string, ZipEntry>();
    const seen = new Set<string>();
    for await (const entry of zip.eachEntry()) {
      const name = archivePath(entry.fileName);
      if (seen.has(name)) throw new Error('Duplicate path in ZIP: ' + name);
      seen.add(name);
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (mode === 0o120000 || entry.generalPurposeBitFlag & 1)
        throw new Error('Symlinks and encrypted ZIP entries are unsupported.');
      expanded += entry.uncompressedSize;
      if (
        ++count > limits.maxEntries ||
        !Number.isSafeInteger(expanded) ||
        expanded > limits.maxExpandedBytes
      )
        throw new Error(
          'ZIP exceeds the configured entry or expanded-byte limit.'
        );
      if (
        name.endsWith('/') ||
        name.split('/').some((part) => part.startsWith('.')) ||
        name.startsWith('__MACOSX/')
      )
        continue;
      entries.set(name, entry);
    }
    if (
      entries.size > 0 &&
      [...entries.keys()].every((name) => /\.zip$/i.test(name))
    ) {
      // Cache only parts of the exact source ZIP. Each full wrapper entry
      // path has its own filename, independent of traversal order.
      if (scratch === undefined) {
        const root = join(workDirectory, 'zip-parts');
        await cacheDirectory(root);
        scratch = join(root, cacheKey);
        await cacheDirectory(scratch);
      }
      for (const [name, entry] of entries) {
        const entryPath = [...ancestry, name];
        const key = createHash('sha256')
          .update(JSON.stringify(entryPath))
          .digest('hex');
        const part = join(scratch, key + '.zip');
        if (cacheOnly) {
          assert(
            await validPart(part, entry),
            'Missing or invalid cached ZIP part. Run apply without --overlap-zip-hash.'
          );
        } else {
          await extractPart(zip, entry, part, timing);
        }
        await visit(part, entryPath);
      }
      return;
    }
    for (const [name, entry] of entries) {
      if (files.has(name))
        throw new Error('Duplicate path across ZIP parts: ' + name);
      files.set(name, {
        size: entry.uncompressedSize,
        stream: () => zip.openReadStreamPromise(entry),
      });
    }
  }

  try {
    await visit(source.path, []);
    assert(
      !cacheOnly || scratch,
      '--overlap-zip-hash requires a wrapped ZIP with cached parts. Run ordinary apply.'
    );
    await assertUnchanged(source);
    if (timing)
      timing.open = {
        ms: performance.now() - openingStarted,
        entries: files.size,
      };
    return await run(files);
  } finally {
    // Release all archive descriptors, including cached parts on Windows.
    await Promise.all(
      archives.map(
        (zip) =>
          new Promise<void>((resolve, reject) => {
            const events = zip as Zip & NodeJS.EventEmitter;
            events.once('close', resolve);
            events.once('error', reject);
            zip.close();
          })
      )
    );
  }
}

export type ArchiveFile = { size: number; stream(): Promise<Readable> };

export async function documentText(file: ArchiveFile) {
  if (file.size > 16 * MiB)
    throw new Error('An individual HTML or CSV entry exceeds 16 MiB.');
  const chunks: Buffer[] = [];
  for await (const chunk of await file.stream()) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}
