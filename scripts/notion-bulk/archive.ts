import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, type Stats } from 'node:fs';
import { lstat, mkdir, rename, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';

import {
  flushZipCache,
  identityOf,
  keptPart,
  keptSourceHash,
  partKey,
  recordPart,
  recordSourceHash,
  sameFile,
  withZipCacheLock,
  type Identity,
  type ZipCache,
} from './zip-cache';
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
  const after = await stat(source.path);
  assert(
    sameFile(identityOf(source.identity), identityOf(after)),
    'The ZIP changed while being read.'
  );
}

export async function fingerprintZip(
  path: string,
  identity?: Stats,
  cache?: ZipCache
) {
  const before = identity ?? (await stat(path));
  assert(before.isFile(), 'ZIP must be a regular file.');
  const now = identityOf(before);
  // Hashing a large export costs a quarter of an hour. A run may be told to
  // take the cache's word for an untouched file instead.
  const kept = keptSourceHash(cache, path, now);
  if (kept) return { path, sha256: kept, identity: before };
  const source = { path, sha256: await zipHash(path), identity: before };
  await assertUnchanged(source);
  recordSourceHash(cache, path, source.sha256, now);
  await flushZipCache(cache);
  return source;
}

async function cacheDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  assert((await lstat(path)).isDirectory(), 'Invalid ZIP cache directory.');
}

/**
 * The identity of the part on disk, when it is the entry's bytes. The file
 * is stat'd on both sides of the read: what is recorded then describes the
 * very bytes that passed the check, not a file replaced while it was read.
 */
async function validPart(
  path: string,
  entry: ZipEntry
): Promise<Identity | undefined> {
  const kept = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!kept?.isFile() || kept.size !== entry.uncompressedSize) return undefined;

  let checksum = 0;
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    checksum = crc32(chunk, checksum);
    bytes += chunk.length;
  }
  if (bytes !== entry.uncompressedSize || checksum !== entry.crc32)
    return undefined;
  const before = identityOf(kept);
  return sameFile(before, identityOf(await lstat(path))) ? before : undefined;
}

async function extractPart(
  zip: Zip,
  entry: ZipEntry,
  part: string,
  key: string,
  cache?: ZipCache
) {
  // Reading a part back costs as much as the source hash. A run may be told
  // to take the cache's word for a part it recorded, before any lock: this
  // is the fast path a second plan takes, and it writes nothing.
  if (await keptPart(cache, key, part, entry)) return;
  // Only publish a complete part. Other writers are excluded by the run's
  // checkpoint lock, or, when the parts are shared between output
  // directories, by the cache lock taken here; a forced stop may leave a
  // partial file for the next run to remove.
  const publish = async () => {
    const identity = await extractPartLocked(zip, entry, part);
    recordPart(cache, key, entry, identity);
  };
  await (cache ? withZipCacheLock(cache, publish) : publish());
}

async function extractPartLocked(
  zip: Zip,
  entry: ZipEntry,
  part: string
): Promise<Identity> {
  const partial = part + '.partial';
  await rm(partial, { force: true });
  const already = await validPart(part, entry);
  if (already) return already;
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
    return identityOf(await lstat(part));
  } finally {
    await rm(partial, { force: true });
  }
}

export async function withArchive<T>(
  input: string | FingerprintedZip | PendingZip,
  workDirectory: string,
  limits: { maxEntries: number; maxExpandedBytes: number },
  run: (files: ReadonlyMap<string, ArchiveFile>) => Promise<T>,
  cache?: ZipCache
): Promise<T> {
  const source =
    typeof input === 'string'
      ? await fingerprintZip(input, undefined, cache)
      : input;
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
        // The parts belong to the ZIP, not to one plan's output directory.
        // A named shared cache lets the next plan, in its own directory,
        // find the ones this run wrote.
        const root = join(cache?.directory ?? workDirectory, 'zip-parts');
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
          await extractPart(zip, entry, part, partKey(cacheKey, key), cache);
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
    // Hand on what this run checked only once every part is in place.
    await flushZipCache(cache);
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
