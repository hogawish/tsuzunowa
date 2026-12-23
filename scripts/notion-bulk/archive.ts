import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, type Stats } from 'node:fs';
import { lstat, mkdir, rename, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';

import {
  exportPart,
  isExportAttachment,
  isPartFileRepeatCandidate,
  type ExportPart,
  type PartFile,
} from './split-export';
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
  getLastModDate(options?: { timezone?: 'local' | 'UTC' }): Date;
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

export type ArchiveDigestCache = WeakMap<ArchiveFile, Promise<string>>;

/** Cache only inside one fingerprint-checked archive inventory. Entries that
 * never repeat are not read here; candidates are consumed one stream at a time. */
export async function repeatsPartFileBytes(
  a: ArchiveFile & PartFile,
  b: ArchiveFile & PartFile,
  hashes: ArchiveDigestCache
) {
  if (!isPartFileRepeatCandidate(a, b)) return false;
  const digest = (file: ArchiveFile) => {
    let kept = hashes.get(file);
    if (!kept) {
      kept = (async () => {
        const stream = await (file.reopen?.() ?? file.stream());
        const checked = (async function* () {
          let bytes = 0;
          for await (const chunk of stream) {
            assert(
              Buffer.isBuffer(chunk),
              'ZIP entry reader returned non-byte content.'
            );
            bytes += chunk.length;
            // Every declared size has already reserved its share of the
            // aggregate expanded-byte budget before this reader is opened.
            assert(
              Number.isSafeInteger(bytes) && bytes <= file.size,
              'ZIP entry exceeds declared size.'
            );
            yield chunk;
          }
          assert.equal(
            bytes,
            file.size,
            'ZIP entry differs from declared size.'
          );
        })();
        return sha256(checked);
      })();
      hashes.set(file, kept);
    }
    return kept;
  };
  return (await digest(a)) === (await digest(b));
}

export function zipHash(path: string) {
  return sha256(createReadStream(path));
}

// Parts are measured within opening the archive. Reused receipts report
// bytes avoided separately from bytes actually read for integrity checks.
export type ArchiveTiming = {
  hash: { ms: number; bytes: number; taken: boolean; reused: boolean };
  open: { ms: number; entries: number };
  partsKept: { ms: number; count: number; bytes: number };
  partsWritten: { ms: number; count: number; bytes: number };
  partsReused: { ms: number; count: number; bytesAvoided: number };
};

export const archiveTiming = (): ArchiveTiming => ({
  hash: { ms: 0, bytes: 0, taken: false, reused: false },
  open: { ms: 0, entries: 0 },
  partsKept: { ms: 0, count: 0, bytes: 0 },
  partsWritten: { ms: 0, count: 0, bytes: 0 },
  partsReused: { ms: 0, count: 0, bytesAvoided: 0 },
});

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
  cache?: ZipCache,
  timing?: ArchiveTiming
) {
  const before = identity ?? (await stat(path));
  assert(before.isFile(), 'ZIP must be a regular file.');
  const now = identityOf(before);
  // Hashing a large export costs a quarter of an hour. A run may be told to
  // take the cache's word for an untouched file instead.
  const kept = keptSourceHash(cache, path, now);
  if (kept) {
    const source = { path, sha256: kept, identity: before };
    await assertUnchanged(source);
    if (timing) timing.hash.reused = true;
    return source;
  }
  const hashStarted = performance.now();
  const source = { path, sha256: await zipHash(path), identity: before };
  if (timing)
    timing.hash = {
      ms: performance.now() - hashStarted,
      bytes: before.size,
      taken: true,
      reused: false,
    };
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
  cache?: ZipCache,
  timing?: ArchiveTiming
) {
  // Reading a part back costs as much as the source hash. A run may be told
  // to take the cache's word for a part it recorded, before any lock: this
  // is the fast path a replanning run takes, and it writes nothing.
  const checkingStarted = performance.now();
  if (await keptPart(cache, key, part, entry)) {
    if (timing) {
      timing.partsReused.ms += performance.now() - checkingStarted;
      timing.partsReused.count++;
      timing.partsReused.bytesAvoided += entry.uncompressedSize;
    }
    return;
  }
  // Other writers are excluded by the run's checkpoint lock, or, when the
  // parts are shared between output directories, by the cache lock taken
  // here. Nothing is published, or recorded, outside one of the two.
  const publish = () => extractPartLocked(zip, entry, part, timing);
  const identity = await (cache ? withZipCacheLock(cache, publish) : publish());
  recordPart(cache, key, entry, identity);
}

async function extractPartLocked(
  zip: Zip,
  entry: ZipEntry,
  part: string,
  timing?: ArchiveTiming
): Promise<Identity> {
  // Only publish a complete part. A forced stop may leave a partial file
  // for the next run to remove.
  const partial = part + '.partial';
  await rm(partial, { force: true });
  const checkingStarted = performance.now();
  const valid = await validPart(part, entry);
  if (timing) {
    timing.partsKept.ms += performance.now() - checkingStarted;
    if (valid) {
      timing.partsKept.count++;
      timing.partsKept.bytes += entry.uncompressedSize;
    }
  }
  if (valid) return valid;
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
      timing.partsWritten.count++;
      timing.partsWritten.bytes += entry.uncompressedSize;
    }
    return identityOf(await lstat(part));
  } finally {
    await rm(partial, { force: true });
  }
}

export type ArchiveUsage = {
  entries: number;
  expandedBytes: number;
  /** The numbered parts of split Notion exports found in the envelopes. */
  parts: ExportPart[];
  /** Whether every file came out of one of those parts. */
  onlyParts: boolean;
  /** The export of each file left out because another part repeats it. */
  repeated: string[];
};

/** The checked name of an entry, or undefined when it carries no content. */
function contentEntry(entry: ZipEntry, seen: Set<string>) {
  const name = archivePath(entry.fileName);
  if (seen.has(name)) throw new Error('Duplicate path in ZIP: ' + name);
  seen.add(name);
  const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
  if (mode === 0o120000 || entry.generalPurposeBitFlag & 1)
    throw new Error('Symlinks and encrypted ZIP entries are unsupported.');
  return name.endsWith('/') ||
    name.split('/').some((part) => part.startsWith('.')) ||
    name.startsWith('__MACOSX/')
    ? undefined
    : name;
}

/**
 * The parts a ZIP's own directory lists, without hashing or unpacking it.
 * Undefined when more may sit deeper, inside another envelope.
 */
export async function listedParts(
  path: string,
  budget = { remaining: 100_000 }
) {
  const zip = await yauzl.openPromise(path, {
    autoClose: false,
    strictFileNames: true,
  });
  try {
    const parts: ExportPart[] = [];
    const seen = new Set<string>();
    let envelopes = 0;
    for await (const entry of zip.eachEntry()) {
      assert(
        budget.remaining-- > 0,
        'ZIP entry limit exceeded during part preflight.'
      );
      const name = contentEntry(entry, seen);
      if (!name) continue;
      if (!/\.zip$/i.test(name)) return [];
      const part = exportPart(name, entry);
      if (part) parts.push(part);
      else envelopes++;
    }
    return envelopes ? undefined : parts;
  } finally {
    await closeArchive(zip);
  }
}

export async function withArchive<T>(
  input: string | FingerprintedZip | PendingZip,
  workDirectory: string,
  limits: { maxEntries: number; maxExpandedBytes: number },
  run: (
    files: ReadonlyMap<string, ArchiveFile & PartFile>,
    usage: ArchiveUsage
  ) => Promise<T>,
  cache?: ZipCache,
  timing?: ArchiveTiming,
  // Earlier plans also unpacked a numbered part that held only ZIP files.
  unpackParts = false,
  hashes: ArchiveDigestCache = new WeakMap()
): Promise<T> {
  const source =
    typeof input === 'string'
      ? await fingerprintZip(input, undefined, cache, timing)
      : input;
  const openingStarted = performance.now();
  const cacheOnly = 'expectedSha256' in source;
  const cacheKey = cacheOnly ? source.expectedSha256 : source.sha256;
  assert(/^[a-f0-9]{64}$/.test(cacheKey), 'Invalid ZIP fingerprint.');
  await assertUnchanged(source);
  const files = new Map<string, ArchiveFile & PartFile>();
  const archives: Zip[] = [];
  let scratch: string | undefined;
  let count = 0;
  let expanded = 0;
  const parts: ExportPart[] = [];
  const repeated: string[] = [];
  let onlyParts = true;

  async function visit(file: string, ancestry: string[], inPart?: ExportPart) {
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
      expanded += entry.uncompressedSize;
      if (
        ++count > limits.maxEntries ||
        !Number.isSafeInteger(expanded) ||
        expanded > limits.maxExpandedBytes
      )
        throw new Error(
          'ZIP exceeds the configured entry or expanded-byte limit.'
        );
      // Bound all directory metadata before adding even ignored paths.
      const name = contentEntry(entry, seen);
      if (name) entries.set(name, entry);
    }
    const zipOnly =
      entries.size > 0 &&
      [...entries.keys()].every((name) => /\.zip$/i.test(name));
    if (!unpackParts && !zipOnly) {
      const mixed = [...entries].filter(
        ([name, entry]) =>
          /\.zip$/i.test(name) &&
          !isExportAttachment(name) &&
          exportPart(name, entry)
      );
      assert(
        !mixed.length,
        'Mixed numbered ZIP wrapper contents: ' +
          mixed.map(([name]) => [...ancestry, name].join(' > ')).join(', ') +
          '. The original export/upload layout needs review; no new plan state was saved.'
      );
    }
    if (zipOnly) {
      // Explicit uploads remain files, including a directly supplied part.
      // A nested numbered ZIP is a known envelope. Unknown ZIP-only part
      // contents cannot be guessed to be either uploads or more pages.
      const wrappers = [...entries].filter(
        ([name]) => unpackParts || !isExportAttachment(name)
      );
      if (inPart && !unpackParts) {
        const ambiguous = wrappers.filter(
          ([name, entry]) => !exportPart(name, entry)
        );
        assert(
          !ambiguous.length,
          'Ambiguous ZIP-only part contents: ' +
            ambiguous
              .map(([name]) => [...ancestry, name].join(' > '))
              .join(', ') +
            '. The original export/upload layout needs review; no plan was saved.'
        );
      }
      // Cache only parts of the exact source ZIP. Each full wrapper entry
      // path has its own filename, independent of traversal order.
      if (wrappers.length && scratch === undefined) {
        // The parts belong to the ZIP, not to one plan's output directory.
        // A named shared cache lets the next plan, in its own directory,
        // find the ones this run wrote.
        const root = join(cache?.directory ?? workDirectory, 'zip-parts');
        await cacheDirectory(root);
        scratch = join(root, cacheKey);
        await cacheDirectory(scratch);
      }
      for (const [name, entry] of wrappers) {
        const entryPath = [...ancestry, name];
        const key = createHash('sha256')
          .update(JSON.stringify(entryPath))
          .digest('hex');
        const part = join(scratch!, key + '.zip');
        if (cacheOnly) {
          assert(
            await validPart(part, entry),
            'Missing or invalid cached ZIP part. Run apply without --overlap-zip-hash.'
          );
        } else {
          await extractPart(
            zip,
            entry,
            part,
            partKey(cacheKey, key + '.zip'),
            cache,
            timing
          );
        }
        const numbered = inPart ? undefined : exportPart(name, entry);
        if (numbered) parts.push(numbered);
        await visit(part, entryPath, inPart ?? numbered);
        entries.delete(name);
      }
      if (!entries.size) return;
    }
    if (!inPart) onlyParts = false;
    for (const [name, entry] of entries) {
      const content: ArchiveFile & PartFile = {
        size: entry.uncompressedSize,
        crc32: entry.crc32,
        modified: entry.getLastModDate({ timezone: 'UTC' }).getTime(),
        ...(inPart && {
          part: { exportId: inPart.exportId, number: inPart.number },
        }),
        stream: () => zip.openReadStreamPromise(entry),
        // Multi-source inventory must release one ZIP before indexing the next.
        // Reopen only while consuming an entry; bytes are never buffered here.
        reopen: async () =>
          Readable.from(
            (async function* () {
              const reader = await yauzl.openPromise(file, {
                autoClose: false,
                strictFileNames: true,
              });
              try {
                const stream = await reader.openReadStreamPromise(entry);
                for await (const chunk of stream) yield chunk;
              } finally {
                await closeArchive(reader);
              }
            })(),
            { objectMode: false }
          ),
      };
      const other = files.get(name);
      if (other) {
        if (!(await repeatsPartFileBytes(other, content, hashes)))
          throw new Error('Duplicate path across ZIP parts: ' + name);
        repeated.push(inPart!.exportId);
        continue;
      }
      files.set(name, content);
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
    if (timing)
      timing.open = {
        ms: performance.now() - openingStarted,
        entries: files.size,
      };
    return await run(files, {
      entries: count,
      expandedBytes: expanded,
      parts,
      repeated,
      onlyParts: onlyParts && parts.length > 0,
    });
  } finally {
    // Release all archive descriptors, including cached parts on Windows.
    await Promise.all(archives.map(closeArchive));
  }
}

function closeArchive(zip: Zip) {
  return new Promise<void>((resolve, reject) => {
    const events = zip as Zip & NodeJS.EventEmitter;
    events.once('close', resolve);
    events.once('error', reject);
    zip.close();
  });
}

export type ArchiveFile = {
  size: number;
  /** When its export wrote the entry. */
  modified?: number;
  stream(): Promise<Readable>;
  /** Safe to consume after the inventory callback has closed its ZIP. */
  reopen?(): Promise<Readable>;
  /** `group` joins the ZIPs of one split export into a single namespace. */
  origin?: { source: string; path: string; group?: string };
};

export async function documentText(file: ArchiveFile) {
  if (file.size > 16 * MiB)
    throw new Error('An individual HTML or CSV entry exceeds 16 MiB.');
  const chunks: Buffer[] = [];
  for await (const chunk of await file.stream()) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}
