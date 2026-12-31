import { once } from 'node:events';
import { Readable, type Writable } from 'node:stream';

import type {
  SiteList,
  StaticSiteProgress,
  StaticSiteSummary,
} from '@colanode/core';
import { redis } from '@colanode/server/data/redis';
import { readAvatar } from '@colanode/server/lib/avatars';
import { createLogger } from '@colanode/server/lib/logger';
import type { SiteReader } from '@colanode/server/lib/static-site/access';
import {
  readSite,
  type Site,
  type SiteOptions,
  SiteUnavailableError,
} from '@colanode/server/lib/static-site/read-site';
import {
  listProblems,
  writeSite,
  ZipOutputError,
} from '@colanode/server/lib/static-site/write-site';
import { ZipWriter } from '@colanode/server/lib/static-site/zip-writer';
import {
  grantFileAccess,
  readStoredFile,
} from '@colanode/server/lib/storage/stored-files';

const logger = createLogger('server:static-site');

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

/** Whose export it is. One made with a key belongs to that key alone. */
export type SiteOwner = {
  workspaceId: string;
  userId: string;
  keyId?: string;
};

export type SiteRequest = SiteOwner & {
  id: string;
  rootId: string;
  options: SiteOptions;
  /** The list of an earlier export, as it was handed in. */
  previous?: unknown;
};

/** What the person who asked is told as it is. */
export class SiteRefusedError extends Error {
  constructor(
    readonly reason: 'busy' | 'full' | 'room',
    message: string
  ) {
    super(message);
  }
}

export type StoredProgress = StaticSiteProgress &
  SiteOwner & { rootId: string; startedAt: string };

const progressKey = (id: string) => `static-site:progress:${id}`;

export const nothingYet: StaticSiteProgress = {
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

export const saveProgress = async (
  { id, workspaceId, userId, keyId, rootId }: SiteRequest,
  progress: StaticSiteProgress,
  startedAt = new Date().toISOString()
) => {
  const stored: StoredProgress = {
    ...progress,
    workspaceId,
    userId,
    ...(keyId && { keyId }),
    rootId,
    startedAt,
  };
  const isOver = progress.state === 'done' || progress.state === 'failed';
  await redis.set(progressKey(id), JSON.stringify(stored), {
    EX: progress.archive
      ? Math.max(
          1,
          Math.ceil((Date.parse(progress.archive.expiresAt) - Date.now()) / 1e3)
        )
      : isOver
        ? FINISHED_SECONDS
        : RUNNING_SECONDS,
  });
};

/** The export with this id, if it belongs to whoever asks. */
export const readStoredProgress = async (
  id: string,
  owner: SiteOwner
): Promise<StoredProgress | null> => {
  const text = await redis.get(progressKey(id));
  const stored = text ? (JSON.parse(text) as StoredProgress) : null;
  return stored &&
    stored.workspaceId === owner.workspaceId &&
    stored.userId === owner.userId &&
    stored.keyId === owner.keyId
    ? stored
    : null;
};

/** Whether it is still known, whoever it belongs to. */
export const readState = async (id: string) => {
  const text = await redis.get(progressKey(id));
  return text ? (JSON.parse(text) as StoredProgress).state : null;
};

export const toProgress = ({
  workspaceId: _workspaceId,
  userId: _userId,
  keyId: _keyId,
  rootId: _rootId,
  startedAt: _startedAt,
  ...progress
}: StoredProgress): StaticSiteProgress => progress;

export const deleteProgress = async (id: string) => {
  await redis.del(progressKey(id));
};

const summarize = (site: Site): StaticSiteSummary => {
  const kinds = { page: 0, folder: 0, database: 0, record: 0 };
  for (const { kind } of site.entries.values()) kinds[kind]++;
  const files = [...site.files.values()];
  const sum = (list: typeof files) =>
    list.reduce((total, { size }) => total + size, 0);
  const written = files.filter(({ problem }) => !problem);
  const leftOut = files.filter(({ omitted }) => omitted);
  return {
    pages: kinds.page + kinds.folder,
    databases: kinds.database,
    rows: kinds.record,
    files: written.length,
    fileBytes: sum(written),
    leftOutFiles: leftOut.length,
    leftOutBytes: sum(leftOut),
    unreadableDatabases: site.unreadableDatabases,
    namedPeople: site.namedPeople.size,
    peopleHidden: site.peopleHidden,
  };
};

const running = new Map<string, { userId: string; stop: AbortController }>();

/** Ends an export if this server is writing it. */
export const stopRun = (id: string): boolean => {
  const run = running.get(id);
  run?.stop.abort();
  return !!run;
};

/**
 * One export from start to end. The places for exports are few, and they are
 * the same for those that are sent at once and those that are kept.
 */
export const startRun = (request: SiteRequest, gone?: AbortSignal) => {
  if (
    running.size >= MAX_RUNNING ||
    [...running.values()].some(({ userId }) => userId === request.userId)
  )
    throw new SiteRefusedError(
      'busy',
      'Another export is being written. Please try again when it is done.'
    );
  const stop = new AbortController();
  const signal = gone ? AbortSignal.any([gone, stop.signal]) : stop.signal;
  running.set(request.id, { userId: request.userId, stop });

  const startedAt = new Date().toISOString();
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
      .then(() => saveProgress(request, current, startedAt))
      .catch((err) => logger.warn({ err }, 'Could not save export progress'));
    return saving;
  };

  let isWriting = false;
  let lastMove = Date.now();
  const heartbeat = setInterval(() => {
    void report({}, true);
    if (isWriting && Date.now() - lastMove > STALLED_AFTER) stop.abort();
  }, HEARTBEAT);
  heartbeat.unref();

  return {
    signal,
    stop: () => stop.abort(),
    read: async (reader: SiteReader): Promise<Site> => {
      await report({ state: 'reading' }, true);
      return readSite(
        reader,
        request.workspaceId,
        request.userId,
        request.rootId,
        request.options,
        signal
      );
    },
    /** Writes no faster than the output takes it. */
    write: async (
      site: Site,
      output: Writable,
      onChunk?: (chunk: Uint8Array) => void,
      previous?: SiteList | null
    ) => {
      isWriting = true;
      lastMove = Date.now();
      const ended = (cause?: unknown) =>
        new ZipOutputError('The output has ended.', { cause });
      const zip = new ZipWriter(async (chunk) => {
        if (signal.aborted || output.destroyed) throw ended(output.errored);
        lastMove = Date.now();
        onChunk?.(chunk);
        if (output.write(chunk)) return;
        try {
          await once(output, 'drain', { signal });
        } catch (cause) {
          throw ended(cause);
        }
        lastMove = Date.now();
      });
      return writeSite(site, zip, {
        previous,
        // `canTakeFile` has decided about each file that has a place to read.
        openFile: (file) => readStoredFile(file, grantFileAccess('any')),
        openIcon: async (id) => {
          const { data, type } = await readAvatar(id);
          return { stream: Readable.from([data]), type };
        },
        signal,
        onProgress: (change) => void report({ ...change, state: 'writing' }),
      });
    },
    finish: (
      site: Site,
      archive?: StaticSiteProgress['archive'],
      update?: StaticSiteProgress['update']
    ) => {
      const problems = listProblems(site);
      return report(
        {
          state: 'done',
          problems: problems.slice(0, SHOWN_PROBLEMS),
          problemCount: problems.length,
          summary: summarize(site),
          ...(archive && { archive }),
          ...(update && { update }),
        },
        true
      );
    },
    fail: async (error: unknown) => {
      const isKnown =
        error instanceof SiteRefusedError ||
        error instanceof SiteUnavailableError;
      if (!isKnown && !signal.aborted)
        logger.error({ err: error }, 'Could not write a static site');
      await report(
        {
          state: 'failed',
          error: isKnown
            ? error.message
            : 'The export was interrupted. Please try again.',
        },
        true
      );
    },
    release: () => {
      clearInterval(heartbeat);
      running.delete(request.id);
    },
  };
};
