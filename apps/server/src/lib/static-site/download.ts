import { randomBytes } from 'node:crypto';
import { PassThrough, type Readable } from 'node:stream';

import { generateId, IdType, type StaticSiteProgress } from '@colanode/core';
import { redis } from '@colanode/server/data/redis';
import { readAsPerson } from '@colanode/server/lib/static-site/access';
import {
  nothingYet,
  readStoredProgress,
  saveProgress,
  SiteRefusedError,
  type SiteRequest,
  startRun,
  toProgress,
} from '@colanode/server/lib/static-site/run';

/** A browser starts the download at once, so a ticket need not last. */
const TICKET_SECONDS = 60;

/** What a ticket stands for: an export to write now, or one that is kept. */
export type SiteTicket = SiteRequest & { isKept?: boolean };

const ticketKey = (ticket: string) => `static-site:ticket:${ticket}`;

/**
 * Lets this person download once, within a minute. A download that the browser
 * runs cannot carry the token of the account, so the address does the work of
 * one.
 */
export const createTicket = async (content: SiteTicket): Promise<string> => {
  const ticket = randomBytes(32).toString('base64url');
  await redis.set(ticketKey(ticket), JSON.stringify(content), {
    EX: TICKET_SECONDS,
  });
  return ticket;
};

export const createSiteTicket = async (
  input: Omit<SiteRequest, 'id'>
): Promise<{ id: string; ticket: string }> => {
  const request = { ...input, id: generateId(IdType.Mutation) };
  await saveProgress(request, nothingYet);
  return { id: request.id, ticket: await createTicket(request) };
};

/** Takes what is behind a ticket, which is then used up. */
export const takeSiteTicket = async (
  ticket: string
): Promise<SiteTicket | null> => {
  const stored = await redis.getDel(ticketKey(ticket));
  return stored ? (JSON.parse(stored) as SiteTicket) : null;
};

export const readSiteProgress = async (
  id: string,
  workspaceId: string,
  userId: string
): Promise<StaticSiteProgress | null> => {
  const stored = await readStoredProgress(id, { workspaceId, userId });
  return stored && toProgress(stored);
};

/**
 * Starts writing the export and returns what it writes. Everything that can be
 * refused is refused before the first byte.
 */
export const openSite = async (
  request: SiteRequest,
  /** Ends the work when the reader is gone, also before the first byte. */
  gone: AbortSignal
): Promise<{ stream: Readable; name: string }> => {
  let run;
  try {
    run = startRun(request, gone);
  } catch (error) {
    if (error instanceof SiteRefusedError)
      await saveProgress(request, {
        ...nothingYet,
        state: 'failed',
        error: error.message,
      });
    throw error;
  }
  try {
    const site = await run.read(
      await readAsPerson(request.workspaceId, request.userId)
    );
    const stream = new PassThrough({ highWaterMark: 1024 * 1024 });
    stream.on('close', run.stop);
    // The response ends the stream itself when the reader goes away.
    stream.on('error', () => {});
    void (async () => {
      try {
        await run.write(site, stream);
        stream.end();
        await run.finish(site);
      } catch (error) {
        // An archive that is cut off must not look like a complete one.
        stream.destroy(new Error('The export was interrupted.'));
        await run.fail(error);
      } finally {
        run.release();
      }
    })();
    return { stream, name: site.entries.get(site.rootId)!.name };
  } catch (error) {
    run.release();
    await run.fail(error);
    throw error;
  }
};
