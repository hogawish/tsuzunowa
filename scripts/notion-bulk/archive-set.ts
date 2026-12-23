import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';

import {
  withArchive,
  type ArchiveFile,
  type FingerprintedZip,
} from './archive';
import { identityOf, sameFile, type ZipCache } from './zip-cache';

export const sourcePrefix = (sha256: string) => '@sources/' + sha256 + '/';
export type ArchiveSource = { sha256: string; path: string; size: number };

/** Stable identity of a set, independent of configuration order or aliases. */
export function archiveSetHash(sources: readonly ArchiveSource[]) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'notion-archive-set-v1',
        [...new Set(sources.map(({ sha256 }) => sha256))].sort(),
      ])
    )
    .digest('hex');
}

async function unchanged(sources: readonly FingerprintedZip[]) {
  for (const source of sources)
    assert(
      sameFile(
        identityOf(source.identity),
        identityOf(await stat(source.path))
      ),
      'A source ZIP changed while the archive set was read.'
    );
}

/** Index sequentially, then stream entries lazily. Open handles scale with
 * active readers, not with the number or size of ZIPs in the set. */
export async function withArchiveSet<T>(
  sources: readonly FingerprintedZip[],
  workDirectory: string,
  limits: { maxEntries: number; maxExpandedBytes: number },
  run: (files: ReadonlyMap<string, ArchiveFile>) => Promise<T>,
  cache?: ZipCache
) {
  assert(sources.length, 'Choose at least one ZIP.');
  const unique = new Map<string, FingerprintedZip>();
  for (const source of [...sources].sort((a, b) =>
    a.path.localeCompare(b.path)
  )) {
    assert(
      /^[a-f0-9]{64}$/.test(source.sha256),
      'Invalid source ZIP fingerprint.'
    );
    if (!unique.has(source.sha256)) unique.set(source.sha256, source);
  }
  const files = new Map<string, ArchiveFile>();
  let entries = 0,
    expandedBytes = 0;
  for (const [sha256, source] of [...unique].sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    await withArchive(
      source,
      workDirectory,
      {
        maxEntries: limits.maxEntries - entries,
        maxExpandedBytes: limits.maxExpandedBytes - expandedBytes,
      },
      async (archive, usage) => {
        entries += usage.entries;
        expandedBytes += usage.expandedBytes;
        for (const [path, file] of archive) {
          assert(file.reopen, 'Missing detached archive reader.');
          files.set(sourcePrefix(sha256) + path, {
            size: file.size,
            stream: file.reopen,
            origin: { source: sha256, path },
          });
        }
      },
      cache
    );
  }
  await unchanged(sources);
  try {
    return await run(files);
  } finally {
    await unchanged(sources);
  }
}
