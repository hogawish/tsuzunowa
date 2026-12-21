import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod/v4';

import {
  claimLock,
  saveHarvestCheckpoint,
  withSqliteGuard,
} from './checkpoint';

/**
 * The shared cache holds two things a plan would otherwise work out again
 * from the same untouched bytes: the SHA-256 of the source ZIP, and the
 * parts taken out of a wrapped export together with the CRC-32 check each
 * one passed. Both are keyed by what the file system reports about the
 * file. A file damaged without its size, times or inode moving is not
 * noticed, so a run only reuses them when it is asked to, and a plan built
 * on reused answers is marked unverified in its checkpoint.
 *
 * The cache is shared on purpose: every plan gets its own output directory,
 * and the parts are far too large to write out once per plan.
 */
export const ZIP_CACHE_FORMAT = 1;

const CHECKS_FILE = 'zip-checks.json';
const LOCK_FILE = 'zip-checks.lock';

const number = z.number().refine(Number.isFinite);

/**
 * What the file system says about a file. `birthtimeMs` is when the file was
 * created; `ctimeMs` is when its metadata last changed, which is not the
 * same thing. Both are recorded: a file system that reports neither usefully
 * still leaves the size, the modification time and the inode to compare.
 */
const identityShape = {
  size: number,
  mtimeMs: number,
  ctimeMs: number,
  birthtimeMs: number,
  ino: number,
  dev: number,
};
export type Identity = {
  [field in keyof typeof identityShape]: number;
};

const IDENTITY_FIELDS = Object.keys(identityShape) as (keyof Identity)[];

export const identityOf = (stats: Stats): Identity => ({
  size: stats.size,
  mtimeMs: stats.mtimeMs,
  ctimeMs: stats.ctimeMs,
  birthtimeMs: stats.birthtimeMs,
  ino: stats.ino,
  dev: stats.dev,
});

export const sameFile = (kept: Identity | undefined, now: Identity) =>
  !!kept && IDENTITY_FIELDS.every((field) => kept[field] === now[field]);

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

const cacheSchema = z.strictObject({
  format: z.literal(ZIP_CACHE_FORMAT),
  sources: z.record(
    z.string(),
    z.strictObject({
      ...identityShape,
      path: z.string().min(1),
      sha256: sha256Schema,
    })
  ),
  parts: z.record(
    z.string(),
    z.strictObject({
      ...identityShape,
      crc32: number,
      uncompressedSize: number,
    })
  ),
});

type CacheFile = z.infer<typeof cacheSchema>;

const empty = (): CacheFile => ({
  format: ZIP_CACHE_FORMAT,
  sources: {},
  parts: {},
});

export type ZipCache = {
  readonly directory: string;
  /** Which recorded checks this run is allowed to accept in place of its own. */
  readonly reuse: { sourceHash: boolean; parts: boolean };
  /** How many checks this run accepted instead of making. */
  readonly skipped: { sourceHash: number; parts: number };
  /** What the cache held when this run opened it. */
  kept: CacheFile;
  /** What this run checked itself and can hand to the next one. */
  learned: CacheFile;
};

/**
 * A file of another format, a half-written one or one somebody edited costs
 * only the checks it held: the run makes them again and writes them back.
 */
async function readCacheFile(directory: string): Promise<CacheFile> {
  const text = await readFile(join(directory, CHECKS_FILE), 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    }
  );
  if (text === undefined) return empty();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return empty();
  }
  const parsed = cacheSchema.safeParse(value);
  return parsed.success ? parsed.data : empty();
}

export async function openZipCache(
  directory: string,
  reuse: { sourceHash: boolean; parts: boolean }
): Promise<ZipCache> {
  // The run that needs the cache creates it. A plan writes into a new output
  // directory every time, and the cache is never inside one of them.
  await mkdir(directory, { recursive: true, mode: 0o700 });
  assert(
    (await lstat(directory)).isDirectory(),
    'Invalid ZIP cache directory.'
  );
  return {
    directory,
    reuse,
    skipped: { sourceHash: 0, parts: 0 },
    kept: await readCacheFile(directory),
    learned: empty(),
  };
}

/**
 * Hold the cache while writing to it. The checkpoint lock covers one output
 * directory, and the whole point of this cache is that several output
 * directories share it, so it needs a lock of its own.
 */
export async function withZipCacheLock<T>(
  cache: ZipCache,
  run: () => Promise<T>
) {
  return withSqliteGuard(
    join(cache.directory, 'zip-checks.guard.sqlite'),
    'The ZIP cache is locked by another migration process.',
    async () => {
      const path = join(cache.directory, LOCK_FILE);
      const lock = await claimLock(path, {
        subject: 'The ZIP cache',
        taken: 'Another run took the ZIP cache. Try again.',
      });
      try {
        await lock.writeFile(String(process.pid) + '\n');
        return await run();
      } finally {
        try {
          await lock.close();
        } finally {
          await unlink(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          });
        }
      }
    },
    { waitForLock: true }
  );
}

const sourceKey = (path: string) =>
  createHash('sha256').update(path).digest('hex');

/** The part cache key is bound to the fingerprint of the ZIP it came out of. */
export const partKey = (sourceSha256: string, entryKey: string) =>
  sourceSha256 + '/' + entryKey;

/** The recorded SHA-256 of this exact file, when the run may accept it. */
export function keptSourceHash(
  cache: ZipCache | undefined,
  path: string,
  now: Identity
) {
  if (!cache?.reuse.sourceHash) return undefined;
  const kept = cache.kept.sources[sourceKey(path)];
  if (!kept || kept.path !== path || !sameFile(kept, now)) return undefined;
  cache.skipped.sourceHash++;
  return kept.sha256;
}

export function recordSourceHash(
  cache: ZipCache | undefined,
  path: string,
  sha256: string,
  identity: Identity
) {
  if (!cache) return;
  cache.learned.sources[sourceKey(path)] = { path, sha256, ...identity };
}

/** Whether the part on disk is the one this cache saw pass its CRC-32 check. */
export async function keptPart(
  cache: ZipCache | undefined,
  key: string,
  path: string,
  entry: { crc32: number; uncompressedSize: number }
) {
  if (!cache?.reuse.parts) return false;
  const kept = cache.kept.parts[key];
  if (
    !kept ||
    kept.crc32 !== entry.crc32 ||
    kept.uncompressedSize !== entry.uncompressedSize
  )
    return false;
  const now = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!now?.isFile() || !sameFile(kept, identityOf(now))) return false;
  cache.skipped.parts++;
  return true;
}

export function recordPart(
  cache: ZipCache | undefined,
  key: string,
  entry: { crc32: number; uncompressedSize: number },
  identity: Identity
) {
  if (!cache) return;
  cache.learned.parts[key] = {
    crc32: entry.crc32,
    uncompressedSize: entry.uncompressedSize,
    ...identity,
  };
}

/**
 * Write what this run checked back into the cache under its lock, keeping
 * whatever another run recorded meanwhile. The file is replaced, never
 * edited in place, through a name no other run can be using.
 */
export async function flushZipCache(cache: ZipCache | undefined) {
  if (!cache) return;
  const learned = cache.learned;
  if (
    !Object.keys(learned.sources).length &&
    !Object.keys(learned.parts).length
  )
    return;
  await withZipCacheLock(cache, async () => {
    const current = await readCacheFile(cache.directory);
    const merged: CacheFile = {
      format: ZIP_CACHE_FORMAT,
      sources: { ...current.sources, ...learned.sources },
      parts: { ...current.parts, ...learned.parts },
    };
    await saveHarvestCheckpoint(join(cache.directory, CHECKS_FILE), merged);
    cache.kept = merged;
  });
  cache.learned = empty();
}
