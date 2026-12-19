import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { archivePath } from '../../packages/ui/src/lib/notion-import-html';

type ZipEntry = {
  fileName: string;
  uncompressedSize: number;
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

export async function withArchive<T>(
  path: string,
  workDirectory: string,
  limits: { maxEntries: number; maxExpandedBytes: number },
  run: (files: ReadonlyMap<string, ArchiveFile>) => Promise<T>
): Promise<T> {
  const files = new Map<string, ArchiveFile>();
  const archives: Zip[] = [];
  const parts: string[] = [];
  let scratch: string | undefined;
  let count = 0;
  let expanded = 0;

  async function visit(file: string, depth: number) {
    if (depth > 3) throw new Error('ZIP wrapper nesting exceeds 3 levels.');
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
      // Writing out the wrapped parts of a large export takes the better
      // part of an hour, and the run that resumes a transfer needs exactly
      // the same bytes. They are kept, under a name the next run can find,
      // and written again only where one is missing or the wrong length.
      if (scratch === undefined) {
        scratch = join(workDirectory, 'zip-parts');
        await mkdir(scratch, { recursive: true });
      }
      for (const entry of entries.values()) {
        const part = join(scratch, String(parts.length) + '.zip');
        parts.push(part);
        const kept = await stat(part).catch(() => undefined);
        if (kept?.size !== entry.uncompressedSize)
          await pipeline(
            await zip.openReadStreamPromise(entry),
            createWriteStream(part, { mode: 0o600 })
          );
        await visit(part, depth + 1);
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
    await visit(path, 0);
    return await run(files);
  } finally {
    // Await descriptor closure before removing temporary parts on Windows.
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
