import { randomUUID } from 'node:crypto';

import { sql } from 'kysely';

import { database, withStorageLinkLock } from '@colanode/server/data/database';
import { createLogger } from '@colanode/server/lib/logger';

import { externalStorages } from '.';
import { type ExternalStorage, linkMarkerKey, storageError } from './core';

const logger = createLogger('server:storage:link');

const numberKey = (linkId: string, number: bigint) =>
  `tsuzunowa-link/${linkId}/${number}.json`;

const marker = (linkId: string) => JSON.stringify({ format: 1, linkId });
const getExternal = (storageId: string): ExternalStorage => {
  const external = externalStorages.get(storageId);
  if (!external)
    throw storageError(
      'STORAGE_NOT_CONFIGURED',
      'Files cannot be moved to this storage as the server is configured.'
    );
  return external;
};

const notConnected = () =>
  storageError(
    'STORAGE_NOT_CONNECTED',
    'The storage does not hold the marker of this server. It may not be mounted.'
  );

/**
 * Ties an empty storage to this server. An administrator does this once.
 *
 * It is never done on its own: the empty directory that is left when a file
 * server is not mounted looks just like a new storage.
 */
export const linkExternalStorage = async (storageId: string) => {
  const external = getExternal(storageId);
  const known = await database
    .selectFrom('storage_links')
    .select('storage_id')
    .where('storage_id', '=', storageId)
    .executeTakeFirst();
  if (known)
    throw storageError('ALREADY_LINKED', 'The storage is already in use.');

  claimed.delete(storageId);
  const linkId = randomUUID();
  const token = randomUUID();
  if (!(await external.create(linkMarkerKey, marker(linkId))))
    throw storageError(
      'LINKED_TO_ANOTHER_SERVER',
      'The storage already belongs to a server.'
    );
  try {
    // The number is only safe where a key cannot be taken twice.
    if (await external.create(linkMarkerKey, marker(linkId)))
      throw storageError(
        'NO_EXCLUSIVE_CREATE',
        'The storage replaces an object that it was told to keep.'
      );
    await external.create(numberKey(linkId, 0n), token);
    await database
      .insertInto('storage_links')
      .values({
        storage_id: storageId,
        link_id: linkId,
        number: '0',
        token,
        checked_at: new Date(),
      })
      .execute();
  } catch (error) {
    await external.remove(numberKey(linkId, 0n)).catch(() => undefined);
    await external.remove(linkMarkerKey).catch(() => undefined);
    throw error;
  }
};

/** Fails unless the storage is there and is the one that was linked. */
export const assertConnected = async (storageId: string, linkId: string) => {
  if ((await getExternal(storageId).readText(linkMarkerKey)) !== marker(linkId))
    throw notConnected();
};

const stop = async (storageId: string, reason: string) => {
  await database
    .updateTable('storage_links')
    .set({ stop_reason: reason, stopped_at: new Date() })
    .where('storage_id', '=', storageId)
    .execute();
  logger.error(
    { storageId, reason },
    'Stopped changing an external storage. Another server may be using it, or the database was restored'
  );
  return null;
};

/**
 * Raises the number that the database and the storage both hold.
 *
 * A copy of the database, or one restored from a backup, falls behind as soon
 * as the other server raises it. It then stops for good, and can only read.
 *
 * Each number is an object of its own that only one server can create, and the
 * previous one is removed before the database moves on. So of two servers that
 * start from the same number, one gets through.
 */
const raise = async (storageId: string): Promise<string | null> => {
  const external = getExternal(storageId);
  const link = await database
    .selectFrom('storage_links')
    .selectAll()
    .where('storage_id', '=', storageId)
    .executeTakeFirst();
  if (!link || link.stop_reason) return null;

  const found = await external.readText(linkMarkerKey);
  if (found === null) throw notConnected();
  if (found !== marker(link.link_id))
    return stop(storageId, 'LINKED_TO_ANOTHER_SERVER');

  const number = BigInt(link.number);
  const current = numberKey(link.link_id, number);
  const next = numberKey(link.link_id, number + 1n);
  const token = link.next_token ?? randomUUID();
  if (!link.next_token)
    // Written first, so that a crash from here on can be told from another
    // server taking the number.
    await database
      .updateTable('storage_links')
      .set({ next_token: token })
      .where('storage_id', '=', storageId)
      .execute();

  if (await external.create(next, token)) {
    if ((await external.readText(current)) !== link.token) {
      await external.remove(next);
      return stop(storageId, 'NUMBER_IS_BEHIND');
    }
  } else if ((await external.readText(next)) !== token)
    return stop(storageId, 'NUMBER_IS_TAKEN');
  await external.remove(current);

  await database
    .updateTable('storage_links')
    .set({
      number: String(number + 1n),
      token,
      next_token: null,
      checked_at: sql`now()`,
    })
    .where('storage_id', '=', storageId)
    .execute();
  return link.link_id;
};

const running = new Map<string, Promise<string | null>>();

/**
 * To be called before the storage is changed. Returns the id of the link, or
 * null when this server must not change the storage. Throws when the storage
 * cannot be reached, which may pass.
 */
export const claimStorage = (storageId: string): Promise<string | null> => {
  const current = running.get(storageId);
  if (current) return current;
  const claim = (async () => {
    // Another process of this server may be raising the number.
    for (let attempt = 0; attempt < 20; attempt++) {
      const locked = await withStorageLinkLock(storageId, () =>
        raise(storageId)
      );
      if (locked) return locked.result;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw storageError('STORAGE_BUSY', 'The storage is being checked.');
  })()
    .then((linkId) => {
      if (linkId) claimed.set(storageId, { linkId, at: Date.now() });
      else claimed.delete(storageId);
      return linkId;
    })
    .finally(() => running.delete(storageId));
  running.set(storageId, claim);
  return claim;
};

const claimed = new Map<string, { linkId: string; at: number }>();
const claimLastsMs = 30_000;

/**
 * As `claimStorage`, but one from the last half minute will do. Enough to add
 * objects, whose keys no other server uses. Removing one needs a claim of its
 * own.
 */
export const claimStorageAgain = async (storageId: string) => {
  const last = claimed.get(storageId);
  return last && Date.now() - last.at < claimLastsMs
    ? last.linkId
    : claimStorage(storageId);
};
