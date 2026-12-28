import { createHash } from 'node:crypto';

import { expect, it } from 'vitest';

import { createSiteList } from '@colanode/core';
import {
  type SiteFolder,
  SiteFolderError,
  updateSiteFolder,
} from '@colanode/core/lib/static-site-folder';
import { ZipWriter } from '@colanode/server/lib/static-site/zip-writer';

const sha256 = (content: string | Uint8Array) =>
  createHash('sha256').update(content).digest('hex');
const createSha256 = () => {
  const hash = createHash('sha256');
  return {
    update: (chunk: Uint8Array) => void hash.update(chunk),
    hex: () => hash.digest('hex'),
  };
};
const key = (letter: string) => letter.repeat(20);

type Files = Record<string, string>;
const listOf = (files: Files) =>
  createSiteList(
    'site',
    Object.fromEntries(
      Object.entries(files).map(([path, content]) => [
        path,
        { size: Buffer.byteLength(content), sha256: sha256(content) },
      ])
    ),
    sha256
  );
const withList = (files: Files): Files => ({
  ...files,
  'export.json': JSON.stringify(listOf(files)),
});

const before = withList({
  'index.html': 'old index',
  'contents.html': 'old contents',
  [`pages/${key('a')}.html`]: 'kept page',
  [`pages/${key('b')}.html`]: 'a page that goes',
  [`files/${key('c')}-x.txt`]: 'attachment that goes',
  [`files/${key('d')}-y.txt`]: 'attachment that stays',
  [`files/${key('e')}-z.txt`]: 'attachment with a new name',
});
const after = withList({
  'index.html': 'new index',
  'contents.html': 'new contents',
  [`pages/${key('a')}.html`]: 'kept page',
  [`pages/${key('f')}.html`]: 'a page that is new',
  [`files/${key('0')}-x.txt`]: 'attachment that is new',
  [`files/${key('d')}-y.txt`]: 'attachment that stays',
  [`files/${key('e')}-w.txt`]: 'attachment with a new name',
});

/** Only what differs, as the server writes it. */
const pack = async (
  change: (path: string, content: string) => string,
  earlier: Files = before
) => {
  const chunks: Uint8Array[] = [];
  const zip = new ZipWriter(async (chunk) => void chunks.push(chunk.slice()));
  for (const [path, content] of Object.entries(after)) {
    if (earlier[path] === content) continue;
    // Has another name in the earlier one.
    if (path.endsWith('-w.txt') && earlier === before) continue;
    const bytes = Buffer.from(change(path, content));
    if (path.startsWith('files/'))
      await zip.addStream(
        `new/${path}`,
        (async function* () {
          yield bytes.subarray(0, 5);
          yield bytes.subarray(5);
        })(),
        // Written with the record for files above 4 GiB.
        0xffffffff
      );
    else await zip.addText(`new/${path}`, bytes.toString());
  }
  await zip.addText('update.json', '{}');
  await zip.end();
  return Buffer.concat(chunks);
};

const streamOf = (...chunks: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });

/** Stops working after so many changes: once, or for good like a crash. */
const createFolder = (
  initial: Files,
  failAt = Infinity,
  isCrash = false
): SiteFolder & { files: Map<string, string>; steps: number } => {
  const files = new Map(Object.entries(initial));
  const folder = {
    files,
    steps: 0,
    list: async () =>
      new Map(
        [...files].map(([path, text]) => [path, Buffer.byteLength(text)])
      ),
    read: async (path: string) => {
      if (!files.has(path)) throw new Error(`${path} is missing`);
      return streamOf(Buffer.from(files.get(path)!));
    },
    write: async (path: string, chunks: AsyncIterable<Uint8Array>) => {
      const all: Uint8Array[] = [];
      for await (const chunk of chunks) all.push(chunk);
      try {
        step();
      } catch (error) {
        // A browser makes the file first, and fills it when all has arrived.
        if (isCrash && !files.has(path)) files.set(path, '');
        throw error;
      }
      files.set(path, Buffer.concat(all).toString());
    },
    remove: async (path: string) => {
      step();
      files.delete(path);
    },
  };
  const step = () => {
    folder.steps++;
    if (isCrash ? folder.steps >= failAt : folder.steps === failAt)
      throw new Error('The disk said no');
  };
  return folder;
};

const run = (
  folder: SiteFolder,
  archive: Buffer,
  open?: (start: number, end: number) => ReadableStream<Uint8Array>
) =>
  updateSiteFolder({
    folder,
    createHash: createSha256,
    request: async () => ({
      size: archive.length,
      open: async (start, end) =>
        open?.(start, end) ?? streamOf(archive.subarray(start, end + 1)),
    }),
  });
const same = (_: string, content: string) => content;

it('brings the folder up to date', async () => {
  const folder = createFolder(before);
  expect(await run(folder, await pack(same))).toMatchObject({
    added: 3,
    changed: 2,
    removed: 3,
    unchanged: 2,
  });
  expect(Object.fromEntries(folder.files)).toEqual(after);
});

it('never leaves a mix behind, wherever a step fails', async () => {
  const archive = await pack(same);
  const counted = createFolder(before);
  await run(counted, archive);
  const outcomes = new Set<string>();
  for (let failAt = 1; failAt <= counted.steps; failAt++) {
    const folder = createFolder(before, failAt);
    const error = await run(folder, archive).then(
      () => null,
      (reason: unknown) => reason
    );
    const now = Object.fromEntries(folder.files);
    if (!error) {
      // At most files of the update are left, which no page shows.
      expect(
        Object.fromEntries(
          [...folder.files].filter(([path]) => !path.startsWith('tsuzunowa-'))
        )
      ).toEqual(after);
      continue;
    }
    expect(error).toBeInstanceOf(SiteFolderError);
    if (folder.files.has('tsuzunowa-update/journal.json')) {
      // Only what no page shows any more is left, and it says so.
      expect(String(error)).toContain('update the folder again');
      expect(now['index.html']).toBe('new index');
      outcomes.add('to finish');
    } else if (folder.files.get('export.json') === before['export.json']) {
      expect(
        Object.fromEntries([...folder.files].filter(([path]) => path in before))
      ).toEqual(before);
      outcomes.add('as before');
    }
    await run(folder, archive);
    expect(Object.fromEntries(folder.files)).toEqual(after);
  }
  expect(outcomes).toEqual(new Set(['as before', 'to finish']));
});

it.each([
  ['an update', before],
  ['the first export', {} as Files],
])('finishes after a crash of %s, wherever it was', async (_, before) => {
  const archive = await pack(same, before);
  const counted = createFolder(before);
  await run(counted, archive);
  for (let failAt = 1; failAt <= counted.steps; failAt++) {
    const crashed = createFolder(before, failAt, true);
    await run(crashed, archive).catch(() => {});
    const left = Object.fromEntries(crashed.files);
    // Pages are only touched once everything needed to finish is there.
    if (
      !('tsuzunowa-update/journal.json' in left) &&
      left['export.json'] === before['export.json']
    )
      for (const [path, content] of Object.entries(before))
        expect(left[path]).toBe(content);
    const folder = createFolder(left);
    await run(folder, archive);
    expect(Object.fromEntries(folder.files), `step ${failAt}`).toEqual(after);
  }
});

it('changes nothing when a file did not arrive as it was sent', async () => {
  for (const broken of ['index.html', `files/${key('0')}-x.txt`]) {
    const folder = createFolder(before);
    await expect(
      run(
        folder,
        await pack((path, text) => (path === broken ? 'other' : text))
      )
    ).rejects.toThrow('did not arrive');
    expect(Object.fromEntries(folder.files)).toEqual(before);
  }
});

it('goes on after the connection broke off', async () => {
  const archive = await pack(same);
  const folder = createFolder(before);
  const directory = archive.readUInt32LE(archive.length - 6);
  let breaks = 0;
  await run(folder, archive, (start, end) =>
    start < directory && breaks++ < 2
      ? streamOf(archive.subarray(start, start + 250))
      : streamOf(archive.subarray(start, end + 1))
  );
  expect(breaks).toBeGreaterThan(1);
  expect(Object.fromEntries(folder.files)).toEqual(after);
}, 15_000);

it('refuses to write outside of the export', async () => {
  for (const name of ['new/../evil.html', 'new/pages/x.html', 'new/run.exe']) {
    const chunks: Uint8Array[] = [];
    const zip = new ZipWriter(async (chunk) => void chunks.push(chunk.slice()));
    await zip.addText(name, 'x');
    await zip.end();
    const folder = createFolder(before);
    await expect(run(folder, Buffer.concat(chunks))).rejects.toThrow(
      'not an export'
    );
    expect(Object.fromEntries(folder.files)).toEqual(before);
  }
});
