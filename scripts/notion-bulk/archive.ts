import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, type Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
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

/**
 * What the file system says about a file, as the integrity checks already
 * read it: the same fields assertUnchanged compares while a ZIP is open.
 */
type Identity = {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  dev: number;
};

const identityOf = ({ size, mtimeMs, ctimeMs, ino, dev }: Stats): Identity => ({
  size,
  mtimeMs,
  ctimeMs,
  ino,
  dev,
});

const sameFile = (kept: Identity | undefined, now: Identity) =>
  !!kept &&
  (['size', 'mtimeMs', 'ctimeMs', 'ino', 'dev'] as const).every(
    (field) => kept[field] === now[field]
  );

/**
 * Checks a run may hand to the next one. Hashing the source and reading
 * every cached part back costs the better part of an hour on a real
 * export, and both answer the same question each time while nothing is
 * touched. Reusing them trusts what the file system reports: a file
 * damaged without its size, times or inode changing is not noticed. So
 * the caller has to ask for it, and nothing writes this file unless it
 * does.
 */
type ZipChecks = {
  source?: Identity & { path: string; sha256: string };
  parts?: Record<
    string,
    Identity & { crc32: number; uncompressedSize: number }
  >;
};

const CHECKS_FILE = 'zip-checks.json';

async function readChecks(directory: string): Promise<ZipChecks> {
  const text = await readFile(join(directory, CHECKS_FILE), 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    }
  );
  if (text === undefined) return {};
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const checks = value as ZipChecks;
    return {
      ...(checks.source &&
        typeof checks.source === 'object' &&
        typeof checks.source.sha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(checks.source.sha256) && {
          source: checks.source,
        }),
      ...(checks.parts &&
        typeof checks.parts === 'object' &&
        !Array.isArray(checks.parts) && { parts: checks.parts }),
    };
  } catch {
    // A half-written or hand-edited file costs only the checks it saved.
    return {};
  }
}

async function writeChecks(directory: string, checks: ZipChecks) {
  const file = join(directory, CHECKS_FILE);
  const partial = file + '.partial';
  await rm(partial, { force: true });
  await writeFile(partial, JSON.stringify(checks), { mode: 0o600 });
  await rename(partial, file);
}

export async function fingerprintZip(
  path: string,
  identity?: Stats,
  reuseFrom?: string,
  timing?: ArchiveTiming
) {
  const before = identity ?? (await stat(path));
  assert(before.isFile(), 'ZIP must be a regular file.');
  const now = identityOf(before);
  const kept = reuseFrom ? (await readChecks(reuseFrom)).source : undefined;
  if (kept && kept.path === path && sameFile(kept, now)) {
    const source = { path, sha256: kept.sha256, identity: before };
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
  if (reuseFrom)
    await writeChecks(reuseFrom, {
      ...(await readChecks(reuseFrom)),
      source: { path, sha256: source.sha256, ...now },
    });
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
  checks?: ZipChecks,
  timing?: ArchiveTiming
) {
  // Only publish a complete part. The run's checkpoint lock excludes other
  // writers; a forced stop may leave a partial file for the next run to remove.
  const partial = part + '.partial';
  await rm(partial, { force: true });
  const remember = async () => {
    if (!checks) return;
    const written = await lstat(part);
    (checks.parts ??= {})[basename(part)] = {
      crc32: entry.crc32,
      uncompressedSize: entry.uncompressedSize,
      ...identityOf(written),
    };
  };
  const kept = checks?.parts?.[basename(part)];
  const checkingStarted = performance.now();
  if (
    kept &&
    kept.crc32 === entry.crc32 &&
    kept.uncompressedSize === entry.uncompressedSize
  ) {
    const now = await lstat(part).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (now?.isFile() && sameFile(kept, identityOf(now))) {
      if (timing) {
        timing.partsReused.ms += performance.now() - checkingStarted;
        timing.partsReused.count++;
        timing.partsReused.bytesAvoided += entry.uncompressedSize;
      }
      return;
    }
  }
  const valid = await validPart(part, entry);
  if (timing) {
    timing.partsKept.ms += performance.now() - checkingStarted;
    if (valid) {
      timing.partsKept.count++;
      timing.partsKept.bytes += entry.uncompressedSize;
    }
  }
  if (valid) return remember();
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
    await remember();
    if (timing) {
      timing.partsWritten.ms += performance.now() - writingStarted;
      timing.partsWritten.count++;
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
  reuseChecks = false,
  timing?: ArchiveTiming
): Promise<T> {
  const source =
    typeof input === 'string'
      ? await fingerprintZip(
          input,
          undefined,
          reuseChecks ? workDirectory : undefined,
          timing
        )
      : input;
  const openingStarted = performance.now();
  const checks = reuseChecks ? await readChecks(workDirectory) : undefined;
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
          await extractPart(zip, entry, part, checks, timing);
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
    if (checks) await writeChecks(workDirectory, checks);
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
