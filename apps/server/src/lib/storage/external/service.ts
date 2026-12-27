import { statfs } from 'node:fs/promises';

import { sql } from 'kysely';

import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { createLogger } from '@colanode/server/lib/logger';
import { failureName } from '@colanode/server/lib/storage/read-failure';

import { externalStorages } from '.';
import { runDeletions } from './deletions';
import { announceStart, claimStorage, claimStorageAgain } from './link';
import { setDiskLow } from './room';
import { readStorageSettings } from './settings';
import { decideUploads, runTransfer, takeTransfer } from './transfers';

const logger = createLogger('server:storage:transfer');
const workMs = 30_000;
/** Raised even when idle, so that a copy of the database soon falls behind. */
const raiseMs = 60_000;
/**
 * How long a server that has just started leaves the storages alone. If all of
 * it is a copy, its proof included, and the original is running, that one raises
 * the number in the meantime, and this one finds out before it changes anything.
 */
const settleMs = 3 * raiseMs;

/** The linked storages that can be changed right now. */
const reachable = async (claim: typeof claimStorage): Promise<string[]> => {
  const links = await database
    .selectFrom('storage_links')
    .select('storage_id')
    .where('stop_reason', 'is', null)
    .execute();
  const found: string[] = [];
  for (const { storage_id: id } of links) {
    if (!externalStorages.has(id)) continue;
    try {
      if (await claim(id)) found.push(id);
    } catch (error) {
      logger.warn(
        { storageId: id, storageError: failureName(error) },
        'An external storage cannot be used right now'
      );
    }
  }
  return found;
};

/**
 * The disk that receives uploads, and what should stay free on it: a tenth, or
 * twice the largest file. Null when there is no such disk.
 */
export const readDiskRoom = async () => {
  const { provider } = config.storage;
  if (provider.type !== 'file') return null;
  try {
    const disk = await statfs(provider.directory);
    const { rows } = await sql<{ size: string | null }>`
      SELECT max(size) AS size FROM uploads
    `.execute(database);
    const totalBytes = disk.blocks * disk.bsize;
    return {
      totalBytes,
      freeBytes: disk.bavail * disk.bsize,
      floorBytes: Math.max(totalBytes / 10, Number(rows[0]?.size ?? 0) * 2),
    };
  } catch {
    // The directory is created by the first upload.
    return null;
  }
};

export const isDiskLow = async (): Promise<boolean> => {
  const room = await readDiskRoom();
  return !!room && room.freeBytes < room.floorBytes;
};

/** One round of work: apply the rules, move files, delete what is due. */
export const runStorageTransfers = async (stopped: AbortSignal) => {
  const { enabled } = await readStorageSettings();
  if (enabled) {
    while (!stopped.aborted && (await decideUploads()) > 0);
    const work = async () => {
      while (!stopped.aborted) {
        const transfer = await takeTransfer(await reachable(claimStorageAgain));
        if (!transfer) return;
        await runTransfer(transfer, stopped);
      }
    };
    await Promise.all(
      Array.from({ length: config.storage.transfer.parallel }, work)
    );
  }
};

/** Deletes what is due, and holds back new uploads while the disk is low. */
export const makeRoom = async (stopped: AbortSignal) => {
  const { enabled } = await readStorageSettings();
  const { rows } = await sql`
    SELECT 1 FROM storage_deletions WHERE deleted_at IS NULL LIMIT 1
  `.execute(database);
  const low = (enabled || rows.length > 0) && (await isDiskLow());
  setDiskLow(enabled && low);
  if (low) logger.warn('The disk that receives uploads is running out');
  if (!rows.length) return;
  await runDeletions({ hurry: low }, stopped);
  if (low) setDiskLow(enabled && (await isDiskLow()));
};

/**
 * Starts nothing at all, not even a timer, on a server without an external
 * storage in its configuration.
 */
export const startStorageTransfers = (): (() => Promise<void>) => {
  if (!externalStorages.size) return async () => undefined;

  const stop = new AbortController();
  const repeat = (every: number, work: () => Promise<unknown>) => {
    let running: Promise<void> | undefined;
    const run = () => {
      // A round can take hours. The next one waits for it.
      running ??= work()
        .then(
          () => undefined,
          (error) =>
            logger.error(
              { storageError: failureName(error) },
              'Moving files to an external storage failed'
            )
        )
        .finally(() => (running = undefined));
    };
    let timer: NodeJS.Timeout | undefined;
    const first = setTimeout(() => {
      timer = setInterval(run, every).unref();
      run();
    }, settleMs).unref();
    return async () => {
      clearTimeout(first);
      clearInterval(timer);
      await running;
    };
  };
  const announced = Promise.all(
    [...externalStorages.keys()].map((id) =>
      announceStart(id).catch((error) =>
        logger.warn(
          { storageId: id, storageError: failureName(error) },
          'An external storage cannot be used right now'
        )
      )
    )
  );
  // Apart from each other, so that a long copy holds up neither the number
  // nor the deletions that make room.
  const stops = [
    repeat(workMs, () => runStorageTransfers(stop.signal)),
    repeat(workMs, () => makeRoom(stop.signal)),
    repeat(raiseMs, () => reachable(claimStorage)),
  ];
  return async () => {
    stop.abort();
    await Promise.all([announced, ...stops.map((end) => end())]);
  };
};
