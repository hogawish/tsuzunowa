import assert from 'node:assert/strict';

/**
 * Notion splits a large export into numbered parts, and a larger one into
 * several downloads which each carry some of those parts. Every part repeats
 * the export's own ID in its name, inside the download, where renaming the
 * download does not reach it. That is the evidence used here; the name of
 * the downloaded file is never consulted.
 */
export type ExportPart = {
  exportId: string;
  number: number;
  size: number;
  crc32: number;
};

export type SplitExport = {
  exportId: string;
  /** The part numbers present, in order. */
  parts: number[];
  /** Numbers absent below the highest one present. */
  missing: number[];
  /** Nothing in a download states how many parts there are in all. */
  totalKnown: false;
  /** Copies left out because another part holds the same file. */
  repeatedFiles?: number;
  sources: { path: string; parts: number[] }[];
};

const PART =
  /(?:^|\/)(Export(?:Block)?-(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}))-Part-([^/]+)\.zip$/i;

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const ATTACHMENT = new RegExp(
  `(?:^|/)Export(?:Block)?-(?:[0-9a-f]{32}|${UUID})/attachments/${UUID}/`,
  'i'
);

/**
 * Some exports keep every uploaded file in one folder of their own instead
 * of beside its page. An HTML or CSV file in there is what somebody
 * uploaded, whether or not a page still shows it, and never a Notion page.
 */
export const isExportAttachment = (path: string) => ATTACHMENT.test(path);

/** Metadata can reject a repeat; it never proves byte equality. */
export type PartFile = {
  size: number;
  crc32: number;
  part?: { exportId: string; number: number };
};

/** Candidate scope for a streamed byte comparison between export parts. */
export function isPartFileRepeatCandidate(a: PartFile, b: PartFile) {
  return (
    !!a.part &&
    !!b.part &&
    a.part.exportId === b.part.exportId &&
    a.part.number !== b.part.number &&
    a.size === b.size &&
    a.crc32 === b.crc32
  );
}

export function exportPart(
  name: string,
  entry: { uncompressedSize: number; crc32: number }
): ExportPart | undefined {
  const match = name.match(PART);
  if (match)
    assert(
      /^[1-9]\d{0,4}$/.test(match[2]!),
      'Export part numbers must be canonical positive integers (1-99999).'
    );
  return match
    ? {
        exportId: match[1]!
          .toLowerCase()
          .replace(
            /([a-f0-9]{8})-([a-f0-9]{4})-([a-f0-9]{4})-([a-f0-9]{4})-([a-f0-9]{12})$/,
            '$1$2$3$4$5'
          ),
        number: Number(match[2]),
        size: entry.uncompressedSize,
        crc32: entry.crc32,
      }
    : undefined;
}

/** "1-3, 7" */
export function partRanges(numbers: readonly number[]) {
  const ranges: [number, number][] = [];
  for (const number of numbers) {
    const last = ranges.at(-1);
    if (last && last[1] === number - 1) last[1] = number;
    else ranges.push([number, number]);
  }
  return ranges
    .map(([from, to]) => (from === to ? String(from) : from + '-' + to))
    .join(', ');
}

/** Gather the parts of each export, wherever they were found. */
export function splitExports(
  sources: readonly { path: string; parts: readonly ExportPart[] }[],
  maxMissingNumbers = 100_000,
  /** The export of every copy that was left out. */
  repeated: readonly string[] = []
): SplitExport[] {
  const repeatCounts = new Map<string, number>();
  for (const id of repeated)
    repeatCounts.set(id, (repeatCounts.get(id) ?? 0) + 1);
  const exports = new Map<string, { number: number; path: string }[]>();
  for (const { path, parts } of sources)
    for (const { exportId, number } of parts) {
      const found = exports.get(exportId) ?? [];
      found.push({ number, path });
      exports.set(exportId, found);
    }
  return [...exports]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([exportId, found]) => {
      const sorted = (numbers: number[]) =>
        [...new Set(numbers)].sort((a, b) => a - b);
      const parts = sorted(found.map(({ number }) => number));
      maxMissingNumbers -= parts.at(-1)! - parts.length;
      assert(
        maxMissingNumbers >= 0,
        'Export missing-part inventory exceeds the configured metadata limit.'
      );
      const present = new Set(parts);
      return {
        exportId,
        parts,
        missing: Array.from(
          { length: parts.at(-1)! },
          (_, index) => index + 1
        ).filter((number) => !present.has(number)),
        totalKnown: false as const,
        repeatedFiles: repeatCounts.get(exportId) ?? 0,
        sources: [...new Set(found.map(({ path }) => path))].map((path) => ({
          path,
          parts: sorted(
            found
              .filter((part) => part.path === path)
              .map(({ number }) => number)
          ),
        })),
      };
    });
}

/** One part number must stand for one part. */
export function assertDistinctParts(
  sources: readonly { path: string; parts: readonly ExportPart[] }[]
) {
  const seen = new Map<string, ExportPart & { path: string }>();
  for (const { path, parts } of sources)
    for (const part of parts) {
      const key = part.exportId + ':' + part.number;
      const other = seen.get(key);
      if (other) {
        const same = other.size === part.size && other.crc32 === part.crc32;
        throw new Error(
          'Part ' +
            part.number +
            ' of one Notion export is present twice, with ' +
            (same ? 'matching' : 'different') +
            ' size/CRC metadata: ' +
            [...new Set([other.path, path])].join(' and ') +
            (same
              ? '. Keep one copy of each part.'
              : '. Download the export again and use one complete set.')
        );
      }
      seen.set(key, { ...part, path });
    }
}

export function assertNoMissingParts(exports: readonly SplitExport[]) {
  const incomplete = exports.filter(({ missing }) => missing.length);
  assert(
    !incomplete.length,
    incomplete
      .map(
        ({ parts, missing, sources }) =>
          'A Notion export is missing part ' +
          partRanges(missing) +
          ' (found ' +
          partRanges(parts) +
          ' in ' +
          sources.map(({ path }) => path).join(', ') +
          ').'
      )
      .join(' ') +
      ' List every bundle of the export in zips. To plan an incomplete export on purpose, set allowMissingParts to true.'
  );
}

export function splitExportDifferences(exports: readonly SplitExport[]) {
  return exports.flatMap(({ exportId, parts, missing, repeatedFiles }) => [
    ...(repeatedFiles
      ? [
          {
            code: 'export-files-repeated',
            setting: exportId,
            count: repeatedFiles,
            message:
              'Several parts hold a file at the same path with matching streamed SHA-256 bytes. One verified copy of each is used.',
          },
        ]
      : []),
    ...(missing.length
      ? [
          {
            code: 'export-parts-missing',
            setting: exportId,
            count: missing.length,
            message:
              'Planned without part ' +
              partRanges(missing) +
              '. Pages, files and links in those parts are absent.',
          },
        ]
      : []),
    // Neither Export nor ExportBlock states the total, even for Part-1.
    {
      code: 'export-last-part-unconfirmed',
      setting: exportId,
      message:
        'Part ' +
        parts.at(-1) +
        ' is the last one found. The ZIPs do not state the total, so a missing final bundle cannot be detected. Compare with the downloads Notion offered.',
    },
  ]);
}
