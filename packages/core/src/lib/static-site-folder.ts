import {
  createSiteList,
  isSiteAttachment,
  isSitePath,
  readSiteList,
  SITE_LIST,
  SITE_UPDATE_ROOT,
  type SiteList,
  type SiteListFile,
  type SiteListProblem,
} from '@colanode/core/lib/static-site-list';

// Brings an export on somebody's disk up to date. The app and the program for
// Agents both use this, so it needs nothing but what browsers and Node have.

export type SiteFolder = {
  /** Every file in the folder and its size. */
  list: () => Promise<Map<string, number>>;
  read: (path: string) => Promise<ReadableStream<Uint8Array>>;
  /**
   * Either all of it is there afterwards, or what was there before. A new file
   * may be left empty when the program is stopped meanwhile.
   */
  write: (path: string, chunks: AsyncIterable<Uint8Array>) => Promise<void>;
  /** Not an error when it is gone already. */
  remove: (path: string) => Promise<void>;
};

export type SiteHash = {
  update: (chunk: Uint8Array) => void;
  hex: () => string;
};

/** An archive that the server has written and keeps. */
export type SiteArchive = {
  size: number;
  /** Bytes from `start` up to and including `end`. */
  open: (start: number, end: number) => Promise<ReadableStream<Uint8Array>>;
  /** Why it is a whole export although there was a list. */
  reason?: SiteListProblem;
};

export type SiteFolderResult = {
  added: number;
  changed: number;
  removed: number;
  unchanged: number;
  /** Files in the folder that no export has put there. */
  others: number;
  received: number;
  /** Why everything was written anew. */
  reason?: SiteListProblem;
};

/** Says what is wrong with the folder or the archive, in plain words. */
export class SiteFolderError extends Error {}

/** Only there during an update. What is in it goes when the update ends. */
export const SITE_STAGE = 'tsuzunowa-update/';
const STAGE = SITE_STAGE;
const STAGED = `${STAGE}new/`;
const BACKUP = `${STAGE}old/`;
const JOURNAL = `${STAGE}journal.json`;
const ATTEMPTS = 5;

type Journal = {
  /** Copied from the stage to their place. */
  write: string[];
  remove: string[];
  /** Deleted last, when no page shows them any more. */
  removeAttachments: string[];
};

async function* chunksOf(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

const collect = async (stream: ReadableStream<Uint8Array>) => {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of chunksOf(stream)) {
    chunks.push(chunk);
    size += chunk.length;
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return all;
};

const textOf = async (stream: ReadableStream<Uint8Array>) =>
  new TextDecoder().decode(await collect(stream));

async function* once(text: string) {
  yield new TextEncoder().encode(text);
}

type ZipEntry = { name: string; offset: number; packed: number };

const brokeOff = () => new Error('The connection broke off.');

const notAnArchive = () =>
  new SiteFolderError('What the server sent is not an export.');

/** Finds the files in an archive by the directory at its end. */
const readDirectory = async ({ size, open }: SiteArchive) => {
  const tailStart = Math.max(0, size - 200);
  const tail = await collect(await open(tailStart, size - 1));
  if (tail.length !== size - tailStart) throw brokeOff();
  const view = new DataView(tail.buffer);
  let end = tail.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw notAnArchive();
  let length = view.getUint32(end + 12, true);
  let start = view.getUint32(end + 16, true);
  if (end >= 20 && view.getUint32(end - 20, true) === 0x07064b50) {
    const at = Number(view.getBigUint64(end - 12, true)) - tailStart;
    if (at < 0 || view.getUint32(at, true) !== 0x06064b50) throw notAnArchive();
    length = Number(view.getBigUint64(at + 40, true));
    start = Number(view.getBigUint64(at + 48, true));
  }
  const directory = await collect(await open(start, start + length - 1));
  if (directory.length !== length) throw brokeOff();
  const data = new DataView(directory.buffer);
  const entries: ZipEntry[] = [];
  for (let at = 0; at < directory.length; ) {
    if (data.getUint32(at, true) !== 0x02014b50) throw notAnArchive();
    const nameLength = data.getUint16(at + 28, true);
    const extraLength = data.getUint16(at + 30, true);
    const values = [
      data.getUint32(at + 24, true),
      data.getUint32(at + 20, true),
      data.getUint32(at + 42, true),
    ];
    // Numbers that did not fit follow in this order.
    let large = at + 46 + nameLength + 4;
    values.forEach((value, index) => {
      if (value !== 0xffffffff) return;
      values[index] = Number(data.getBigUint64(large, true));
      large += 8;
    });
    entries.push({
      name: new TextDecoder().decode(
        directory.subarray(at + 46, at + 46 + nameLength)
      ),
      packed: values[1]!,
      offset: values[2]!,
    });
    at += 46 + nameLength + extraLength + data.getUint16(at + 32, true);
  }
  return { entries, end: start };
};

/** Hands out a stream in pieces of any length. */
class ByteReader {
  private readonly chunks: AsyncGenerator<Uint8Array>;
  private rest: Uint8Array<ArrayBufferLike> = new Uint8Array();

  constructor(stream: ReadableStream<Uint8Array>) {
    this.chunks = chunksOf(stream);
  }

  async *take(count: number): AsyncGenerator<Uint8Array> {
    let left = count;
    while (left > 0) {
      if (!this.rest.length) {
        const { done, value } = await this.chunks.next();
        if (done) throw brokeOff();
        this.rest = value;
      }
      const part = this.rest.subarray(0, left);
      this.rest = this.rest.subarray(part.length);
      left -= part.length;
      yield part;
    }
  }

  async read(count: number): Promise<Uint8Array> {
    const all = new Uint8Array(count);
    let at = 0;
    for await (const part of this.take(count)) {
      all.set(part, at);
      at += part.length;
    }
    return all;
  }

  async close() {
    await this.chunks.return(undefined);
  }
}

async function* inflate(source: AsyncGenerator<Uint8Array>) {
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      const { done, value } = await source.next();
      if (done) controller.close();
      else controller.enqueue(new Uint8Array(value));
    },
  }).pipeThrough(new DecompressionStream('deflate-raw'));
  yield* chunksOf(stream);
}

const otherPage = () =>
  new SiteFolderError(
    'This folder has the export of another page. Nothing was changed. Choose the folder that belongs to this page, or an empty one.'
  );

/** A failure to write to the folder, which trying again does not help. */
class WriteError extends Error {}

const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

type UpdateOptions = {
  folder: SiteFolder;
  createHash: () => SiteHash;
  /** Asks the server for an update of this list, or for all without one. */
  request: (previous: SiteList | null) => Promise<SiteArchive>;
  /** Reads the attachments that are there as well, to find damaged ones. */
  verify?: boolean;
  onProgress?: (received: number, total: number) => void;
};

/**
 * Brings the folder to what the server has now. An empty folder gets all.
 *
 * Nothing that the export shows is touched until everything new is there and
 * has been checked. If replacing the pages fails then, they are put back. If it
 * is cut off, the next run finishes it first.
 */
export const updateSiteFolder = async ({
  folder,
  createHash,
  request,
  verify = false,
  onProgress,
}: UpdateOptions): Promise<SiteFolderResult> => {
  const sha256 = (text: string) => {
    const hash = createHash();
    hash.update(new TextEncoder().encode(text));
    return hash.hex();
  };
  const hashOf = async (path: string) => {
    const hash = createHash();
    for await (const chunk of chunksOf(await folder.read(path)))
      hash.update(chunk);
    return hash.hex();
  };

  await finishUpdate(folder);
  const before = await folder.list();
  const clearStage = async () => {
    for (const path of (await folder.list()).keys())
      if (path.startsWith(STAGE)) await folder.remove(path);
  };
  await clearStage();
  const local = new Map(
    [...before].filter(([path]) => !path.startsWith(STAGE))
  );
  // A first export that was cut off leaves attachments and nothing else.
  const isStarted = [...local.keys()].every(
    (path) => isSiteAttachment(path) && isSitePath(path.normalize('NFC'))
  );
  if (!local.has(SITE_LIST) && !isStarted)
    throw new SiteFolderError(
      'This folder has other files and no export that can be updated. Choose the folder of an earlier export, which has a file named export.json, or an empty folder.'
    );

  // What is really there counts, not what the list says. Everything else is
  // asked for again.
  let previous: SiteList | null = null;
  let reason: SiteListProblem | undefined;
  let localSite: unknown;
  const have: Record<string, SiteListFile> = {};
  if (local.has(SITE_LIST)) {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(await textOf(await folder.read(SITE_LIST)));
    } catch {
      // Damaged, which is what an unreadable list counts as.
    }
    localSite = (parsed as { site?: unknown } | null)?.site;
    const list = readSiteList(parsed, sha256);
    if (typeof list === 'string') reason = list;
    else {
      for (const [path, file] of Object.entries(list.files))
        if (
          local.get(path) === file.size &&
          ((isSiteAttachment(path) && !verify) ||
            (await hashOf(path)) === file.sha256)
        )
          have[path] = file;
      previous = createSiteList(list.site, have, sha256);
    }
  }

  const archive = await request(previous);
  if (archive.reason === 'other-page') throw otherPage();
  reason ??= archive.reason;

  const received = new Map<string, SiteListFile>();
  /** Attachments go to their place at once, where no page shows them yet. */
  const placed = new Set<string>();
  const placeOf = (path: string) =>
    isSiteAttachment(path) ? path : STAGED + path;
  const receive = async (path: string, chunks: AsyncIterable<Uint8Array>) => {
    const hash = createHash();
    let size = 0;
    let sourceError: unknown;
    const counted = async function* () {
      try {
        for await (const chunk of chunks) {
          hash.update(chunk);
          size += chunk.length;
          yield chunk;
        }
      } catch (error) {
        sourceError = error;
        throw error;
      }
    };
    if (isSiteAttachment(path)) placed.add(path);
    try {
      await folder.write(placeOf(path), counted());
    } catch (error) {
      throw sourceError ?? new WriteError(`${path}: ${describe(error)}`);
    }
    received.set(path, { size, sha256: hash.hex() });
  };

  let journal: Journal;
  let next: SiteList;
  try {
    const { entries, end } = await readDirectory(archive);
    const isUpdate = entries.some(({ name }) =>
      name.startsWith(SITE_UPDATE_ROOT)
    );
    let reader: ByteReader | null = null;
    for (let index = 0, attempt = 1; index < entries.length; ) {
      const entry = entries[index]!;
      try {
        reader ??= new ByteReader(await archive.open(entry.offset, end - 1));
        const head = new DataView((await reader.read(30)).buffer);
        if (head.getUint32(0, true) !== 0x04034b50) throw notAnArchive();
        const skip = head.getUint16(26, true) + head.getUint16(28, true);
        await reader.read(skip);
        const path = isUpdate
          ? entry.name.startsWith(SITE_UPDATE_ROOT)
            ? entry.name.slice(SITE_UPDATE_ROOT.length)
            : null
          : entry.name;
        const content = reader.take(entry.packed);
        if (path === null) for await (const _ of content);
        else if (path !== SITE_LIST && !isSitePath(path)) throw notAnArchive();
        else await receive(path, inflate(content));
        const from = entry.offset + 30 + skip + entry.packed;
        const until = entries[index + 1]?.offset ?? end;
        await reader.read(until - from);
        onProgress?.(until, archive.size);
        index++;
        attempt = 1;
      } catch (error) {
        await reader?.close().catch(() => {});
        reader = null;
        // A long download may break off. It goes on with the same file.
        if (
          error instanceof SiteFolderError ||
          error instanceof WriteError ||
          attempt++ >= ATTEMPTS
        )
          throw error;
        await new Promise((resolve) => setTimeout(resolve, attempt * 500));
      }
    }
    await reader?.close();

    if (!received.has(SITE_LIST)) throw notAnArchive();
    const list = readSiteList(
      JSON.parse(await textOf(await folder.read(STAGED + SITE_LIST))),
      sha256
    );
    if (typeof list === 'string') throw notAnArchive();
    next = list;
    // The list was damaged or old, and still names its page.
    if (typeof localSite === 'string' && localSite !== next.site)
      throw otherPage();
    const bySha = new Map(
      Object.entries(have).map(([path, { sha256: hash }]) => [hash, path])
    );
    for (const [path, file] of Object.entries(next.files)) {
      if (received.get(path)?.sha256 === file.sha256) continue;
      if (have[path]?.sha256 === file.sha256) continue;
      // Only its name is new.
      const from = received.has(path) ? undefined : bySha.get(file.sha256);
      if (from) await receive(path, chunksOf(await folder.read(from)));
      if (received.get(path)?.sha256 !== file.sha256)
        throw new SiteFolderError(
          `${path} did not arrive as it is on the server. Please try again.`
        );
    }
    // One that broke off on the server is in the archive and not in the list.
    for (const path of placed)
      if (!next.files[path] && !local.has(path)) await folder.remove(path);

    const old = [...local.keys()].filter(
      (path) =>
        isSitePath(path.normalize('NFC')) && !next.files[path.normalize('NFC')]
    );
    journal = {
      write: [...received.keys()].filter(
        (path) => !isSiteAttachment(path) && path !== SITE_LIST
      ),
      remove: old.filter((path) => !isSiteAttachment(path)),
      removeAttachments: old.filter(isSiteAttachment),
    };
    for (const path of [...journal.write, ...journal.remove])
      if (local.has(path))
        await folder.write(BACKUP + path, chunksOf(await folder.read(path)));
    await folder.write(JOURNAL, once(JSON.stringify(journal)));
  } catch (error) {
    // The export is as it was. Only what was put beside it goes again.
    for (const path of placed)
      if (!local.has(path)) await folder.remove(path).catch(() => {});
    await clearStage().catch(() => {});
    throw error instanceof SiteFolderError
      ? error
      : new SiteFolderError(
          `The export in the folder was not changed. ${describe(error)}`,
          { cause: error }
        );
  }

  try {
    await replacePages(folder, journal);
  } catch (error) {
    try {
      for (const path of [...journal.write, ...journal.remove])
        if (local.has(path))
          await folder.write(path, chunksOf(await folder.read(BACKUP + path)));
        else await folder.remove(path);
      await folder.remove(JOURNAL);
      for (const path of placed)
        if (!local.has(path)) await folder.remove(path);
      await clearStage();
    } catch {
      throw new SiteFolderError(
        `Replacing the pages failed halfway: ${describe(error)} Close programs that use the folder and update it again. That finishes it.`,
        { cause: error }
      );
    }
    throw new SiteFolderError(
      `The export in the folder was put back as it was. ${describe(error)}`,
      { cause: error }
    );
  }
  await finishAttachments(folder, journal);

  const paths = Object.keys(next.files);
  const isNew = (path: string) => !local.has(path);
  const changed = paths.filter((path) => !isNew(path) && received.has(path));
  return {
    added: paths.filter(isNew).length,
    changed: changed.length,
    removed: journal.remove.length + journal.removeAttachments.length,
    unchanged: paths.filter((path) => !isNew(path)).length - changed.length,
    others: [...local.keys()].filter(
      (path) => path !== SITE_LIST && !isSitePath(path.normalize('NFC'))
    ).length,
    received: archive.size,
    ...(reason && { reason }),
  };
};

const replacePages = async (folder: SiteFolder, journal: Journal) => {
  for (const path of journal.remove) await folder.remove(path);
  for (const path of journal.write)
    await folder.write(path, chunksOf(await folder.read(STAGED + path)));
};

/** The pages are in place. The list comes last: it says that all is done. */
const finishAttachments = async (folder: SiteFolder, journal: Journal) => {
  try {
    for (const path of journal.removeAttachments) await folder.remove(path);
    await folder.write(
      SITE_LIST,
      chunksOf(await folder.read(STAGED + SITE_LIST))
    );
    await folder.remove(JOURNAL);
  } catch (error) {
    throw new SiteFolderError(
      `The pages are up to date, but an old attachment could not be deleted: ${describe(error)} Close programs that use it and update the folder again. That finishes it.`,
      { cause: error }
    );
  }
  // The export is complete. What cannot be deleted now goes next time.
  for (const path of (await folder.list()).keys())
    if (path.startsWith(STAGE)) await folder.remove(path).catch(() => {});
};

/** Finishes an update that was cut off. All it needs is in the folder. */
const finishUpdate = async (folder: SiteFolder) => {
  const files = await folder.list();
  // An empty one was cut off itself, before anything was replaced.
  if (!files.get(JOURNAL)) return;
  const damaged = () =>
    new SiteFolderError(
      'An update of this folder was cut off and cannot be finished. Export into an empty folder instead.'
    );
  let journal: Journal;
  try {
    journal = JSON.parse(await textOf(await folder.read(JOURNAL))) as Journal;
  } catch {
    throw damaged();
  }
  const { write, remove, removeAttachments } = journal;
  if (
    [write, remove, removeAttachments].some(
      (paths) =>
        !Array.isArray(paths) ||
        !paths.every(
          (path) =>
            typeof path === 'string' && isSitePath(path.normalize('NFC'))
        )
    ) ||
    [...write, SITE_LIST].some((path) => !files.has(STAGED + path))
  )
    throw damaged();
  try {
    await replacePages(folder, journal);
  } catch (error) {
    throw new SiteFolderError(
      `An earlier update could not be finished: ${describe(error)} Close programs that use the folder and try again.`,
      { cause: error }
    );
  }
  await finishAttachments(folder, journal);
};
