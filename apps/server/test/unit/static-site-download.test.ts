import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { Readable } from 'node:stream';

import { beforeEach, expect, it, vi } from 'vitest';

import {
  createSiteTicket,
  openSite,
  readSiteProgress,
  takeSiteTicket,
} from '@colanode/server/lib/static-site/download';
import {
  readSite,
  SiteUnavailableError,
} from '@colanode/server/lib/static-site/read-site';
import {
  SiteRefusedError,
  type SiteRequest,
} from '@colanode/server/lib/static-site/run';
import { writeSite } from '@colanode/server/lib/static-site/write-site';
import type { ZipWriter } from '@colanode/server/lib/static-site/zip-writer';

const store = vi.hoisted(() => new Map<string, string>());
vi.mock('@colanode/server/data/redis', () => ({
  initRedis: async () => {},
  redis: {
    quit: async () => {},
    set: async (key: string, value: string) => void store.set(key, value),
    get: async (key: string) => store.get(key) ?? null,
    getDel: async (key: string) => {
      const value = store.get(key) ?? null;
      store.delete(key);
      return value;
    },
  },
}));
vi.mock('@colanode/server/lib/logger', () => ({
  createLogger: () => ({ warn: () => {}, error: () => {} }),
}));
vi.mock('@colanode/server/lib/storage/stored-files', () => ({
  readStoredFile: vi.fn(),
}));
vi.mock('@colanode/server/lib/static-site/access', () => ({
  readAsPerson: async () => ({}),
}));
vi.mock('@colanode/server/lib/static-site/read-site', () => ({
  readSite: vi.fn(),
  SiteUnavailableError: class extends Error {},
}));
vi.mock('@colanode/server/lib/static-site/write-site', () => ({
  writeSite: vi.fn(),
  listProblems: () => [{ page: 'A page', file: 'a.bin', reason: 'Lost' }],
  ZipOutputError: class extends Error {},
}));

const site = {
  rootId: 'page',
  entries: new Map([['page', { name: 'Home', kind: 'page' }]]),
  files: new Map(),
  namedPeople: new Set(),
};
const request = (userId = 'me'): SiteRequest => ({
  id: `export-${userId}`,
  workspaceId: 'workspace',
  userId,
  rootId: 'page',
  options: { everything: false, maxFileSize: null },
});
const never = () => new AbortController().signal;
const progressOf = (userId = 'me') =>
  readSiteProgress(`export-${userId}`, 'workspace', userId);
const ended = async (userId = 'me') =>
  vi.waitFor(async () => {
    const progress = await progressOf(userId);
    expect(progress?.state).toMatch(/done|failed/);
    return progress!;
  });
/** Writes forever, so that the reader decides when it ends. */
const writeForever = async (_: unknown, zip: ZipWriter) => {
  for (let index = 0; ; index++)
    await zip.addText(`${index}.txt`, 'x'.repeat(100_000));
};
const drain = async (stream: Readable) => {
  let size = 0;
  for await (const chunk of stream) size += (chunk as Buffer).length;
  return size;
};

beforeEach(() => {
  store.clear();
  vi.mocked(readSite).mockResolvedValue(site as never);
  vi.mocked(writeSite).mockImplementation(async (_, zip) => {
    await zip.addText('index.html', 'Hello');
    await zip.end();
  });
});

it('lets a ticket be used once', async () => {
  const { id, ticket } = await createSiteTicket({
    workspaceId: 'workspace',
    userId: 'me',
    rootId: 'page',
    options: { everything: true, maxFileSize: 5 },
  });
  expect(await takeSiteTicket('something else')).toBeNull();
  expect(await takeSiteTicket(ticket)).toMatchObject({
    id,
    options: { everything: true, maxFileSize: 5 },
  });
  expect(await takeSiteTicket(ticket)).toBeNull();
});

it('tells only the person who asked how far it is', async () => {
  const { id } = await createSiteTicket({ ...request() });
  expect(await readSiteProgress(id, 'workspace', 'me')).toMatchObject({
    state: 'waiting',
  });
  expect(await readSiteProgress(id, 'workspace', 'other')).toBeNull();
  expect(await readSiteProgress(id, 'other', 'me')).toBeNull();
});

it('sends the archive and then lists what is missing', async () => {
  const { stream, name } = await openSite(request(), never());
  expect(name).toBe('Home');
  expect(await drain(stream)).toBeGreaterThan(0);
  expect(await ended()).toMatchObject({
    state: 'done',
    problemCount: 1,
    problems: [{ file: 'a.bin' }],
  });
});

it('writes only as fast as it is read, and stops with the reader', async () => {
  let written = 0;
  vi.mocked(writeSite).mockImplementation(async (_, zip) => {
    for (;;) {
      await zip.addText(`${written}.txt`, randomBytes(50_000).toString('hex'));
      written++;
    }
  });
  const { stream } = await openSite(request(), never());
  // It stops when there is no more room. On a busy computer that takes a while.
  let before = -1;
  await vi.waitFor(
    () => {
      const now = written;
      const isStill = now > 0 && now === before;
      before = now;
      expect(isStill).toBe(true);
    },
    { interval: 300, timeout: 10_000 }
  );
  stream.destroy();
  expect((await ended()).state).toBe('failed');
  // The place is free again.
  vi.mocked(writeSite).mockResolvedValue(undefined);
  await drain((await openSite(request(), never())).stream);
}, 20_000);

it('refuses a second export of one person and a third at all', async () => {
  vi.mocked(writeSite).mockImplementation(writeForever as never);
  const first = await openSite(request('a'), never());
  await expect(openSite(request('a'), never())).rejects.toThrow(
    SiteRefusedError
  );
  const second = await openSite(request('b'), never());
  await expect(openSite(request('c'), never())).rejects.toThrow(
    SiteRefusedError
  );
  expect((await progressOf('c'))?.error).toContain('Another export');
  first.stream.destroy();
  second.stream.destroy();
  await Promise.all([ended('a'), ended('b')]);
});

it('breaks the download off when writing fails', async () => {
  vi.mocked(writeSite).mockRejectedValue(new Error('secret detail'));
  const { stream } = await openSite(request(), never());
  const [error] = await once(stream.resume(), 'error');
  expect(error).toBeInstanceOf(Error);
  const progress = await ended();
  expect(progress.state).toBe('failed');
  expect(progress.error).not.toContain('secret');
});

it('says when the page cannot be read any more', async () => {
  vi.mocked(readSite).mockRejectedValueOnce(
    new SiteUnavailableError('This page is unavailable.')
  );
  await expect(openSite(request(), never())).rejects.toThrow(
    SiteUnavailableError
  );
  expect((await progressOf())?.error).toBe('This page is unavailable.');
});
