import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';

import {
  withArchive,
  repeatsPartFileBytes,
  type ArchiveDigestCache,
  type ArchiveFile,
  type ArchiveUsage,
  type FingerprintedZip,
} from './archive';
import {
  assertDistinctParts,
  splitExports,
  type PartFile,
  type SplitExport,
} from './split-export';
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

type Indexed = {
  source: FingerprintedZip;
  files: ReadonlyMap<string, ArchiveFile & PartFile>;
  usage: ArchiveUsage;
};

/**
 * Which ZIPs read as one. A ZIP stands alone unless it holds nothing but the
 * parts of one export and another ZIP holds more parts of that same export.
 */
function namespaces(indexed: readonly Indexed[]) {
  const holders = new Map<string, Indexed[]>();
  for (const item of indexed)
    for (const exportId of new Set(
      item.usage.parts.map((part) => part.exportId)
    ))
      holders.set(exportId, [...(holders.get(exportId) ?? []), item]);
  const groups = new Map<string, Indexed[]>();
  const joined = new Set<Indexed>();
  for (const items of holders.values()) {
    if (items.length === 1) continue;
    for (const { source, usage } of items)
      assert(
        usage.onlyParts &&
          new Set(usage.parts.map(({ exportId }) => exportId)).size === 1,
        'A ZIP mixes parts of a split Notion export with other contents: ' +
          source.path +
          '. List the ZIPs as Notion provided them.'
      );
    // The order of the parts, as in an export that was never divided.
    const first = ({ usage }: Indexed) =>
      usage.parts.reduce(
        (minimum, { number }) => Math.min(minimum, number),
        Infinity
      );
    items.sort((a, b) => first(a) - first(b));
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          'notion-split-export-v1',
          ...items.map(({ source }) => source.sha256).sort(),
        ])
      )
      .digest('hex');
    groups.set(key, items);
    items.forEach((item) => joined.add(item));
  }
  for (const item of indexed)
    if (!joined.has(item)) groups.set(item.source.sha256, [item]);
  return [...groups].sort(([a], [b]) => a.localeCompare(b));
}

export type ArchiveSetLayout = {
  splitExports: SplitExport[];
  /** The whole set is one export: its paths carry no source prefix, and it
   * is planned exactly as a single ZIP of the same parts would be. */
  whole: boolean;
};

/** Index sequentially, then stream entries lazily. Open handles scale with
 * active readers, not with the number or size of ZIPs in the set.
 *
 * `separate` keeps every ZIP in a namespace of its own, as plans made before
 * split exports were joined recorded their paths. */
export async function withArchiveSet<T>(
  sources: readonly FingerprintedZip[],
  workDirectory: string,
  limits: { maxEntries: number; maxExpandedBytes: number },
  run: (
    files: ReadonlyMap<string, ArchiveFile>,
    layout: ArchiveSetLayout
  ) => Promise<T>,
  cache?: ZipCache,
  separate = false,
  unpackParts = separate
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
  const indexed: Indexed[] = [];
  // The cache cannot escape this immutable-source inventory or a later run.
  const hashes: ArchiveDigestCache = new WeakMap();
  let entries = 0,
    expandedBytes = 0;
  for (const [, source] of [...unique].sort(([a], [b]) => a.localeCompare(b))) {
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
        indexed.push({ source, files: archive, usage });
      },
      cache,
      undefined,
      unpackParts,
      hashes
    );
  }
  const found = indexed.map(({ source, usage }) => ({
    path: source.path,
    parts: usage.parts,
  }));
  if (!separate) assertDistinctParts(found);
  const spaces = separate
    ? indexed.map((item) => [item.source.sha256, [item]] as const)
    : namespaces(indexed);
  const whole = spaces.length === 1 && spaces[0]![1].length > 1;
  const files = new Map<string, ArchiveFile>();
  const repeated = indexed.flatMap(({ usage }) => usage.repeated);
  for (const [key, items] of spaces) {
    const seen = new Map<string, ArchiveFile & PartFile>();
    for (const { source, files: archive } of items)
      for (const [path, file] of archive) {
        assert(file.reopen, 'Missing detached archive reader.');
        const name = whole ? path : sourcePrefix(key) + path;
        const other = seen.get(path);
        if (other) {
          if (!(await repeatsPartFileBytes(other, file, hashes)))
            throw new Error('Duplicate path across ZIP parts: ' + path);
          repeated.push(file.part!.exportId);
          continue;
        }
        seen.set(path, file);
        files.set(name, {
          size: file.size,
          modified: file.modified,
          stream: file.reopen,
          ...(!whole && {
            origin: {
              source: source.sha256,
              path,
              ...(items.length > 1 && { group: key }),
            },
          }),
        });
      }
  }
  await unchanged(sources);
  try {
    return await run(files, {
      splitExports: splitExports(found, limits.maxEntries, repeated),
      whole,
    });
  } finally {
    await unchanged(sources);
  }
}
