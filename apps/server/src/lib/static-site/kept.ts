import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import {
  mkdir,
  open,
  readdir,
  rename,
  stat,
  statfs,
  unlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';

import { sql } from 'kysely';

import {
  generateId,
  IdType,
  type KeptStaticSite,
  readSiteList,
  type StaticSiteUpdate,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import { config } from '@colanode/server/lib/config';
import { createLogger } from '@colanode/server/lib/logger';
import {
  canStillRead,
  type SiteContents,
  type SiteReader,
} from '@colanode/server/lib/static-site/access';
import type { Site } from '@colanode/server/lib/static-site/read-site';
import {
  deleteProgress,
  nothingYet,
  readState,
  readStoredProgress,
  saveProgress,
  type SiteOwner,
  SiteRefusedError,
  type SiteRequest,
  startRun,
  stopRun,
  toProgress,
} from '@colanode/server/lib/static-site/run';
import {
  findKnownFiles,
  siteKeyOf,
} from '@colanode/server/lib/static-site/write-site';

const logger = createLogger('server:static-site');

/** Exports that are written to the disk of the server, to be fetched later. */
const KEEP_HOURS = 24;
const KEEP_MS = KEEP_HOURS * 60 * 60 * 1000;
const MAX_KEPT = 5;
/** Nothing that is still being written stays untouched for this long. */
const ABANDONED_AFTER = 30 * 60 * 1000;
const SWEEP_INTERVAL = 10 * 60 * 1000;
const POLL_INTERVAL = 400;

const { provider } = config.storage;
const directory = path.join(
  provider.type === 'file' ? provider.directory : tmpdir(),
  'static-sites'
);
const archivePath = (id: string) => path.join(directory, `${id}.zip`);
const partPath = (id: string) => path.join(directory, `${id}.part`);

const contentsKey = (id: string) => `static-site:contents:${id}`;
/** All of one person, including those made with their keys. */
const listKey = ({ workspaceId, userId }: SiteOwner) =>
  `static-site:kept:${workspaceId}:${userId}`;

/** What exports being written are still going to take. */
const reserved = new Map<string, number>();
/** Deleted by their owner while this server was still writing them. */
const unwanted = new Set<string>();

/**
 * Refuses when the disk would run low: a tenth of it, or twice the largest
 * attachment, stays free for the ordinary uploads.
 */
const checkRoom = async (needed: number) => {
  await mkdir(directory, { recursive: true });
  const disk = await statfs(directory);
  const { rows } = await sql<{ size: string | null }>`
    SELECT max(size) AS size FROM uploads
  `.execute(database);
  const floor = Math.max(
    (disk.blocks * disk.bsize) / 10,
    Number(rows[0]?.size ?? 0) * 2
  );
  const others = [...reserved.values()].reduce((sum, size) => sum + size, 0);
  if (disk.bavail * disk.bsize - others - needed < floor)
    throw new SiteRefusedError(
      'room',
      'The server does not have enough free disk space for this export. Choose smaller attachments, or download it directly in the app.'
    );
};

const sha256 = (text: string) =>
  createHash('sha256').update(text).digest('hex');

const listContents = (site: Site): SiteContents => {
  const files = [...site.files.values()].filter(
    ({ stored, problem }) => stored && !problem
  );
  const parents: Record<string, string> = Object.fromEntries(
    files.map(({ id, parentId }) => [id, parentId])
  );
  const trees = [
    ...[...site.entries.values()].map(({ tree }) => tree),
    ...site.rollupTrees.values(),
  ];
  for (const tree of trees)
    tree.forEach(({ id }, index) => {
      if (index) parents[id] = tree[index - 1]!.id;
    });
  return {
    // A result tells of the rows it was worked out from, also of those that are
    // not in the archive themselves.
    ids: [...new Set([...site.entries.keys(), ...site.rollupTrees.keys()])],
    fileIds: files.map(({ id }) => id),
    parents,
  };
};

/** Attachments are not compressed, and pages and rows are small. */
const estimateSize = (site: Site, known: ReadonlyMap<string, unknown>) =>
  [...site.files.values()]
    .filter(({ id, stored }) => stored && !known.has(id))
    .reduce((sum, { size }) => sum + size * 1.001, 0) +
  site.entries.size * 20_000 +
  50_000_000;

const removeFiles = async (id: string) => {
  for (const file of [archivePath(id), partPath(id)])
    await unlink(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT')
        logger.warn({ err: error }, 'Could not delete a kept export');
    });
};

const listIds = async (owner: SiteOwner) => {
  const ids = await redis.sMembers(listKey(owner));
  const known = [];
  for (const id of ids) {
    if (await readState(id)) known.push(id);
    else await redis.sRem(listKey(owner), id);
  }
  return known;
};

const countKept = async (owner: SiteOwner) => {
  const states = await Promise.all((await listIds(owner)).map(readState));
  return states.filter((state) => state && state !== 'failed').length;
};

const writeKept = async (
  request: SiteRequest,
  reader: SiteReader,
  run: ReturnType<typeof startRun>
) => {
  const { id } = request;
  try {
    const site = await run.read(reader);
    const previous =
      request.previous === undefined || request.previous === null
        ? undefined
        : readSiteList(request.previous, sha256, siteKeyOf(site.rootId));
    const base = typeof previous === 'object' ? previous : null;
    const needed = estimateSize(site, findKnownFiles(site, base));
    await checkRoom(needed);
    reserved.set(id, needed);

    const hash = createHash('sha256');
    let size = 0;
    const output = createWriteStream(partPath(id), {
      flags: 'wx',
      mode: 0o600,
      highWaterMark: 1024 * 1024,
    });
    // Whoever writes next, or waits for the end, finds out.
    output.on('error', () => {});
    let update: StaticSiteUpdate | null = null;
    try {
      update = await run.write(
        site,
        output,
        (chunk) => {
          hash.update(chunk);
          size += chunk.length;
          reserved.set(id, Math.max(0, needed - size));
        },
        base
      );
      output.end();
      await finished(output);
    } finally {
      if (!output.writableFinished) {
        output.destroy();
        await finished(output).catch(() => {});
      }
    }
    run.signal.throwIfAborted();
    await rename(partPath(id), archivePath(id));
    await redis.set(contentsKey(id), JSON.stringify(listContents(site)), {
      EX: KEEP_HOURS * 60 * 60,
    });
    await run.finish(
      site,
      {
        name: site.entries.get(site.rootId)!.name,
        size,
        sha256: hash.digest('hex'),
        expiresAt: new Date(Date.now() + KEEP_MS).toISOString(),
      },
      update ??
        (typeof previous === 'string' ? { reason: previous } : undefined)
    );
  } catch (error) {
    await removeFiles(id);
    await run.fail(error);
  } finally {
    reserved.delete(id);
    run.release();
    // The reports above brought it back.
    if (unwanted.delete(id)) await forget(id, request);
  }
};

const forget = async (id: string, owner: SiteOwner) => {
  await removeFiles(id);
  await redis.del(contentsKey(id));
  await redis.sRem(listKey(owner), id);
  await deleteProgress(id);
};

/** Starts an export that goes on by itself. Refuses at once if it cannot. */
export const startKeptSite = async (
  input: Omit<SiteRequest, 'id'>,
  reader: SiteReader
): Promise<string> => {
  if ((await countKept(input)) >= MAX_KEPT)
    throw new SiteRefusedError(
      'full',
      `The server keeps ${MAX_KEPT} exports for each person. Delete one, or wait until one expires.`
    );
  await checkRoom(0);
  const request = { ...input, id: generateId(IdType.Mutation) };
  const run = startRun(request);
  try {
    await saveProgress(request, nothingYet);
    await redis.sAdd(listKey(input), request.id);
    await redis.expire(listKey(input), 2 * KEEP_HOURS * 60 * 60);
  } catch (error) {
    run.release();
    throw error;
  }
  void writeKept(request, reader, run).catch((err) =>
    logger.error({ err }, 'Could not finish a kept export')
  );
  return request.id;
};

/** How far it is, after waiting up to so many seconds for its end. */
export const readKeptSite = async (
  id: string,
  owner: SiteOwner,
  waitSeconds = 0,
  gone?: AbortSignal
): Promise<KeptStaticSite | null> => {
  const until = Date.now() + waitSeconds * 1000;
  for (;;) {
    const stored = await readStoredProgress(id, owner);
    if (!stored) return null;
    if (
      stored.state === 'done' ||
      stored.state === 'failed' ||
      Date.now() >= until ||
      gone?.aborted
    )
      return { id, startedAt: stored.startedAt, progress: toProgress(stored) };
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
  }
};

/** The exports of this page that somebody asked to be kept, newest first. */
export const listKeptSites = async (
  owner: SiteOwner,
  rootId: string
): Promise<KeptStaticSite[]> => {
  const found: KeptStaticSite[] = [];
  for (const id of await listIds(owner)) {
    const stored = await readStoredProgress(id, owner);
    if (stored?.rootId === rootId)
      found.push({
        id,
        startedAt: stored.startedAt,
        progress: toProgress(stored),
      });
  }
  return found.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
};

export const deleteKeptSite = async (
  id: string,
  owner: SiteOwner
): Promise<boolean> => {
  if (!(await readStoredProgress(id, owner))) return false;
  if (stopRun(id)) unwanted.add(id);
  await forget(id, owner);
  return true;
};

export type KeptArchive = {
  name: string;
  size: number;
  read: (start: number, end: number) => Readable;
  close: () => Promise<void>;
};

/**
 * Opens a finished export for whoever it was made for. Everything in it must
 * still be open to them: access that was taken away since then counts. What was
 * only deleted since then does not.
 */
export const openKeptSite = async (
  id: string,
  owner: SiteOwner,
  reader: SiteReader
): Promise<KeptArchive | 'changed' | null> => {
  const stored = await readStoredProgress(id, owner);
  const contents = await redis.get(contentsKey(id));
  if (!stored?.archive || !contents) return null;
  if (
    !(await canStillRead(
      reader,
      owner.workspaceId,
      JSON.parse(contents) as SiteContents
    ))
  )
    return 'changed';
  const { name, size } = stored.archive;
  try {
    const file = await open(archivePath(id));
    if ((await file.stat()).size !== size) {
      await file.close();
      return null;
    }
    return {
      name,
      size,
      read: (start, end) => file.createReadStream({ start, end }),
      close: () => file.close(),
    };
  } catch (error) {
    // Another server wrote it, or it has just expired.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

/** Deletes what is too old, also what a server left behind when it stopped. */
export const sweepKeptSites = async () => {
  const now = Date.now();
  const names = await readdir(directory).catch(() => []);
  for (const name of names) {
    const match = /^([a-z0-9]{28})\.(zip|part)$/.exec(name);
    if (!match || reserved.has(match[1]!)) continue;
    const file = path.join(directory, name);
    try {
      const { mtimeMs } = await stat(file);
      if (now - mtimeMs > (match[2] === 'zip' ? KEEP_MS : ABANDONED_AFTER))
        await unlink(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        logger.warn({ err: error }, 'Could not delete an old export');
    }
  }
};

export const startKeptSiteSweep = (): (() => void) => {
  const sweep = () => void sweepKeptSites();
  sweep();
  const timer = setInterval(sweep, SWEEP_INTERVAL);
  timer.unref();
  return () => clearInterval(timer);
};
