import { randomUUID } from 'node:crypto';

import { sql, type Updateable } from 'kysely';

import { database, withStorageLinkLock } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { createLogger } from '@colanode/server/lib/logger';

import { externalStorages } from '.';
import { type ExternalStorage, linkMarkerKey, storageError } from './core';
import { createStorageWriter, readStorageWriter } from './writer';

const logger = createLogger('server:storage:link');

const numberKey = (linkId: string, number: bigint) =>
  `tsuzunowa-link/${linkId}/${number}.json`;

const marker = (linkId: string) => JSON.stringify({ format: 1, linkId });
const claimText = (token: string, writer: string) => `${token} ${writer}`;
/** The token of a number, whichever server took it. */
const readToken = async (external: ExternalStorage, key: string) =>
  (await external.readText(key))?.split(' ')[0];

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
  const writer = await createStorageWriter();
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
    await external.create(numberKey(linkId, 0n), claimText(token, writer));
    await database
      .insertInto('storage_links')
      .values({
        storage_id: storageId,
        link_id: linkId,
        number: '0',
        token,
        writer,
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
 * Only the server that was confirmed to be the one to write gets that far. Any
 * other one, such as a server on a copy of the database, reads and leaves
 * everything as it is, whether or not the original is running.
 *
 * The number is for what is left. A database restored from a backup, or a
 * server that was copied whole, falls behind as soon as the number is raised
 * elsewhere. It then stops for good, and can only read.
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
  const writer = await readStorageWriter();
  if (writer !== link.writer) {
    if (!readOnly.has(storageId))
      logger.warn(
        { storageId },
        'This server has not been confirmed to be the one that changes the external storage, and only reads from it'
      );
    readOnly.add(storageId);
    return null;
  }
  readOnly.delete(storageId);

  const found = await external.readText(linkMarkerKey);
  if (found === null) throw notConnected();
  if (found !== marker(link.link_id))
    return stop(storageId, 'LINKED_TO_ANOTHER_SERVER');

  const number = BigInt(link.number);
  const current = numberKey(link.link_id, number);
  const next = numberKey(link.link_id, number + 1n);
  const token = link.next_token ?? randomUUID();
  const isCurrent = async () =>
    (await external.readText(current)) === claimText(link.token, writer);
  if (!link.next_token) {
    if (!(await isCurrent())) return stop(storageId, 'NUMBER_IS_BEHIND');
    // Written first, so that a crash from here on can be told from another
    // server taking the number.
    await database
      .updateTable('storage_links')
      .set({ next_token: token })
      .where('storage_id', '=', storageId)
      .execute();
  }

  if (await external.create(next, claimText(token, writer))) {
    if (!(await isCurrent())) {
      await external.remove(next);
      return stop(storageId, 'NUMBER_IS_BEHIND');
    }
  } else if ((await external.readText(next)) !== claimText(token, writer))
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

/** Those that this server was found not to be the writer of. */
const readOnly = new Set<string>();

/** Makes this server the one that writes. See `confirmStorageWriter`. */
const takeOver = async (storageId: string) => {
  const external = getExternal(storageId);
  const link = await database
    .selectFrom('storage_links')
    .selectAll()
    .where('storage_id', '=', storageId)
    .executeTakeFirst();
  if (!link) throw storageError('NOT_LINKED', 'The storage is not registered.');
  if (link.stop_reason)
    throw storageError(link.stop_reason, 'The storage has been stopped.');
  await assertConnected(storageId, link.link_id);
  const writer = await createStorageWriter();
  if (writer === link.writer) return;

  const update = (values: Updateable<DatabaseSchema['storage_links']>) =>
    database
      .updateTable('storage_links')
      .set(values)
      .where('storage_id', '=', storageId)
      .execute();
  const key = (number: bigint) => numberKey(link.link_id, number);
  let number = BigInt(link.number);
  let token = link.token;
  // The next number was taken, but a server was cut off before it wrote that
  // down. This one takes the number after it, which the other cannot have.
  if (
    link.next_token &&
    (await readToken(external, key(number + 1n))) === link.next_token
  ) {
    await external.remove(key(number));
    number += 1n;
    token = link.next_token;
  }
  const behind = () =>
    storageError(
      'NUMBER_IS_BEHIND',
      'Another server has changed the storage since this database was copied.'
    );
  if ((await readToken(external, key(number))) !== token) throw behind();
  const next = randomUUID();
  await update({ number: String(number), token, next_token: next });
  if (!(await external.create(key(number + 1n), claimText(next, writer))))
    throw storageError(
      'NUMBER_IS_TAKEN',
      'Another server is changing the storage at the same time.'
    );
  if ((await readToken(external, key(number))) !== token) {
    await external.remove(key(number + 1n));
    throw behind();
  }
  await external.remove(key(number));
  await update({
    number: String(number + 1n),
    token: next,
    next_token: null,
    writer,
    checked_at: new Date(),
  });
};

/** Another process of this server may be raising the number. */
const withLinkLock = async <T>(storageId: string, work: () => Promise<T>) => {
  for (let attempt = 0; attempt < 20; attempt++) {
    const locked = await withStorageLinkLock(storageId, work);
    if (locked) return locked.result;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw storageError('STORAGE_BUSY', 'The storage is being checked.');
};

/**
 * Says that this server is the one to change the storage from now on. Only an
 * administrator can know that: after moving to another machine, or when the
 * proof on the disk was lost.
 *
 * The server that wrote until now falls behind and can only read. Refused when
 * the storage was changed since the database was copied, because the database
 * then no longer knows what is in it.
 */
export const confirmStorageWriter = async (storageId: string) => {
  await withLinkLock(storageId, () => takeOver(storageId));
  readOnly.delete(storageId);
};

/** Whether this server is the one that changes the storage, and may. */
export const isWriter = async (storageId: string) => {
  const link = await database
    .selectFrom('storage_links')
    .select(['writer', 'stop_reason'])
    .where('storage_id', '=', storageId)
    .executeTakeFirst();
  return (
    !!link && !link.stop_reason && link.writer === (await readStorageWriter())
  );
};

/** Whose storage it is, as the mark in it says. Null when there is no mark. */
export const readMark = async (storageId: string): Promise<string | null> => {
  const text = await getExternal(storageId).readText(linkMarkerKey);
  if (text === null) return null;
  let linkId: unknown;
  try {
    linkId = (JSON.parse(text) as { linkId?: unknown } | null)?.linkId;
  } catch {
    // Not written by this version.
  }
  if (typeof linkId !== 'string' || text !== marker(linkId))
    throw storageError('UNEXPECTED_CONTENT', 'The mark cannot be read.');
  return linkId;
};

/**
 * The link that the storage names. The database may not know of one yet, if it
 * was restored from before the storage was registered.
 */
export const readLinkId = async (storageId: string): Promise<string> => {
  const found = await readMark(storageId);
  if (found === null) throw notConnected();
  const known = await database
    .selectFrom('storage_links')
    .select('link_id')
    .where('storage_id', '=', storageId)
    .executeTakeFirst();
  if (known && known.link_id !== found)
    throw storageError(
      'LINKED_TO_ANOTHER_SERVER',
      'The storage belongs to another server.'
    );
  return found;
};

const listNumbers = async (external: ExternalStorage, linkId: string) => {
  const numbers: bigint[] = [];
  for await (const { key } of external.list(`tsuzunowa-link/${linkId}/`)) {
    const number = /\/(\d+)\.json$/.exec(key)?.[1];
    if (number) numbers.push(BigInt(number));
  }
  return numbers;
};

export const latestNumber = async (
  external: ExternalStorage,
  linkId: string
): Promise<bigint | null> =>
  (await listNumbers(external, linkId)).reduce<bigint | null>(
    (highest, number) =>
      highest === null || number > highest ? number : highest,
    null
  );

/**
 * Lets this server change a storage again after it was stopped, or although
 * its database is older than the storage. Only an administrator can say that,
 * after looking at what a check has found.
 *
 * `number` is the one that the check has seen. If it is no longer the latest,
 * another server is at work, and this one must not take the storage from it.
 */
export const resumeStorage = async (
  storageId: string,
  checked: { linkId: string; number: string | null }
) => {
  await withLinkLock(storageId, async () => {
    if (await isWriter(storageId)) return;
    const external = getExternal(storageId);
    const linkId = await readLinkId(storageId);
    const numbers = await listNumbers(external, linkId);
    const latest = await latestNumber(external, linkId);
    if (
      linkId !== checked.linkId ||
      (latest === null ? null : String(latest)) !== checked.number
    )
      throw storageError(
        'CHANGED_SINCE_CHECK',
        'The storage was changed after it was checked.'
      );
    const writer = await createStorageWriter();
    const token = randomUUID();
    const next = (latest ?? -1n) + 1n;
    if (
      !(await external.create(
        numberKey(linkId, next),
        claimText(token, writer)
      ))
    )
      throw storageError(
        'NUMBER_IS_TAKEN',
        'Another server is changing the storage at the same time.'
      );
    const values = {
      link_id: linkId,
      number: String(next),
      token,
      writer,
      next_token: null,
      stop_reason: null,
      stopped_at: null,
      checked_at: new Date(),
    };
    await database
      .insertInto('storage_links')
      .values({ storage_id: storageId, ...values })
      .onConflict((conflict) =>
        conflict.column('storage_id').doUpdateSet(values)
      )
      .execute();
    // Whoever still counts on one of these finds that it is gone, and stops.
    for (const number of numbers)
      await external.remove(numberKey(linkId, number));
  });
  claimed.delete(storageId);
  readOnly.delete(storageId);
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
  const claim = withLinkLock(storageId, () => raise(storageId))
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
