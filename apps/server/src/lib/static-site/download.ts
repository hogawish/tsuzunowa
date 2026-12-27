import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { PassThrough, type Readable } from 'node:stream';

import { generateId, IdType, type StaticSiteProgress } from '@colanode/core';
import { redis } from '@colanode/server/data/redis';
import { createLogger } from '@colanode/server/lib/logger';
import {
  readSite,
  SiteUnavailableError,
  type SiteOptions,
} from '@colanode/server/lib/static-site/read-site';
import {
  listProblems,
  writeSite,
  ZipOutputError,
} from '@colanode/server/lib/static-site/write-site';
import { ZipWriter } from '@colanode/server/lib/static-site/zip-writer';
import { readStoredFile } from '@colanode/server/lib/storage/stored-files';

const logger = createLogger('server:static-site');

/** A browser starts the download at once, so a ticket need not last. */
const TICKET_SECONDS = 60;
/** A running export says so every minute. Silence means the server stopped. */
const RUNNING_SECONDS = 5 * 60;
const FINISHED_SECONDS = 60 * 60;
const HEARTBEAT = 60 * 1000;
const REPORT_INTERVAL = 1000;
const SHOWN_PROBLEMS = 200;
/** After this long without a byte moving, nobody is there any more. */
const STALLED_AFTER = 10 * 60 * 1000;
/** An export reads a lot, so that only a few run beside the ordinary work. */
const MAX_RUNNING = 2;

export type SiteRequest = {
  id: string;
  workspaceId: string;
  userId: string;
  rootId: string;
  options: SiteOptions;
};

type StoredProgress = StaticSiteProgress &
  Pick<SiteRequest, 'workspaceId' | 'userId'>;

const ticketKey = (ticket: string) => `static-site:ticket:${ticket}`;
const progressKey = (id: string) => `static-site:progress:${id}`;

const nothingYet: StaticSiteProgress = {
  state: 'waiting',
  pages: 0,
  totalPages: 0,
  files: 0,
  totalFiles: 0,
  bytes: 0,
  totalBytes: 0,
  problems: [],
  problemCount: 0,
};

const saveProgress = async (
  { id, workspaceId, userId }: SiteRequest,
  progress: StaticSiteProgress
) => {
  const stored: StoredProgress = { ...progress, workspaceId, userId };
  await redis.set(progressKey(id), JSON.stringify(stored), {
    EX:
      progress.state === 'done' || progress.state === 'failed'
        ? FINISHED_SECONDS
        : RUNNING_SECONDS,
  });
};

/**
 * Lets this person download the export once, within a minute. A download that
 * the browser runs cannot carry the token of the account, so the address does
 * the work of one.
 */
export const createSiteTicket = async (
  input: Omit<SiteRequest, 'id'>
): Promise<{ id: string; ticket: string }> => {
  const request = { ...input, id: generateId(IdType.Mutation) };
  const ticket = randomBytes(32).toString('base64url');
  await saveProgress(request, nothingYet);
  await redis.set(ticketKey(ticket), JSON.stringify(request), {
    EX: TICKET_SECONDS,
  });
  return { id: request.id, ticket };
};

/** Takes the request behind a ticket, which is then used up. */
export const takeSiteTicket = async (
  ticket: string
): Promise<SiteRequest | null> => {
  const stored = await redis.getDel(ticketKey(ticket));
  return stored ? (JSON.parse(stored) as SiteRequest) : null;
};

export const readSiteProgress = async (
  id: string,
  workspaceId: string,
  userId: string
): Promise<StaticSiteProgress | null> => {
  const stored = await redis.get(progressKey(id));
  if (!stored) return null;
  const {
    workspaceId: ofWorkspace,
    userId: ofUser,
    ...progress
  } = JSON.parse(stored) as StoredProgress;
  return ofWorkspace === workspaceId && ofUser === userId ? progress : null;
};

let running = 0;
const runningUsers = new Set<string>();

export class SiteBusyError extends Error {}

/**
 * Starts writing the export and returns what it writes. Everything that can be
 * refused is refused before the first byte.
 */
export const openSite = async (
  request: SiteRequest,
  /** Ends the work when the reader is gone, also before the first byte. */
  gone: AbortSignal
): Promise<{ stream: Readable; name: string }> => {
  let progress = nothingYet;
  let lastReport = 0;
  let saving: Promise<unknown> = Promise.resolve();
  const report = (change: Partial<StaticSiteProgress>, now = false) => {
    progress = { ...progress, ...change };
    if (!now && Date.now() - lastReport < REPORT_INTERVAL) return saving;
    lastReport = Date.now();
    const current = progress;
    // One after the other, so that an older report never comes last.
    saving = saving
      .then(() => saveProgress(request, current))
      .catch((err) => logger.warn({ err }, 'Could not save export progress'));
    return saving;
  };
  const fail = async (error: unknown) => {
    await report(
      {
        state: 'failed',
        error:
          error instanceof SiteBusyError ||
          error instanceof SiteUnavailableError
            ? error.message
            : 'The export was interrupted. Please try again.',
      },
      true
    );
  };

  if (running >= MAX_RUNNING || runningUsers.has(request.userId)) {
    const error = new SiteBusyError(
      'Another export is being written. Please try again when it is done.'
    );
    await fail(error);
    throw error;
  }
  running++;
  runningUsers.add(request.userId);
  let output: PassThrough | null = null;
  let lastMove = Date.now();
  const heartbeat = setInterval(() => {
    void report({}, true);
    if (output && Date.now() - lastMove > STALLED_AFTER) output.destroy();
  }, HEARTBEAT);
  heartbeat.unref();
  const release = () => {
    clearInterval(heartbeat);
    running--;
    runningUsers.delete(request.userId);
  };

  const stopped = new AbortController();
  const signal = AbortSignal.any([gone, stopped.signal]);
  try {
    await report({ state: 'reading' }, true);
    const site = await readSite(
      request.workspaceId,
      request.userId,
      request.rootId,
      request.options,
      signal
    );

    const stream = new PassThrough({ highWaterMark: 1024 * 1024 });
    output = stream;
    stream.on('close', () => stopped.abort());
    // The response ends the stream itself when the reader goes away.
    stream.on('error', () => {});
    lastMove = Date.now();

    const zip = new ZipWriter(async (chunk) => {
      if (signal.aborted) throw new ZipOutputError('The download has ended.');
      lastMove = Date.now();
      if (stream.write(chunk)) return;
      try {
        await once(stream, 'drain', { signal });
      } catch (cause) {
        throw new ZipOutputError('The download has ended.', { cause });
      }
      lastMove = Date.now();
    });
    const problems = () => {
      const all = listProblems(site);
      return {
        problems: all.slice(0, SHOWN_PROBLEMS),
        problemCount: all.length,
      };
    };
    void (async () => {
      try {
        await writeSite(site, zip, {
          openFile: readStoredFile,
          signal,
          onProgress: (change) => void report({ ...change, state: 'writing' }),
        });
        stream.end();
        await report({ state: 'done', ...problems() }, true);
      } catch (error) {
        if (!signal.aborted)
          logger.error({ err: error }, 'Could not write a static site');
        // An archive that is cut off must not look like a complete one.
        stream.destroy(new Error('The export was interrupted.'));
        await fail(error);
      } finally {
        release();
      }
    })();
    return { stream, name: site.entries.get(site.rootId)!.name };
  } catch (error) {
    release();
    if (!(error instanceof SiteUnavailableError) && !gone.aborted)
      logger.error({ err: error }, 'Could not read a static site');
    await fail(error);
    throw error;
  }
};
