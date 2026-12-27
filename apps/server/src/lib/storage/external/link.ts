import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import { sql } from 'kysely';

import { database, withStorageLinkLock } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { createLogger } from '@colanode/server/lib/logger';

import { externalStorages } from '.';
import { type ExternalStorage, linkMarkerKey, storageError } from './core';
import { createStorageWriter, readStorageWriter } from './writer';

const logger = createLogger('server:storage:link');

const numberKey = (linkId: string, number: bigint) =>
  `tsuzunowa-link/${linkId}/${number}.json`;

const startKey = (linkId: string) => `tsuzunowa-link/${linkId}/started.json`;

const marker = (linkId: string) => JSON.stringify({ format: 1, linkId });
const claimText = (token: string, writer: string) => `${token} ${writer}`;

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

/** Another process of this server may be raising the number. */
const withLinkLock = async <T>(storageId: string, work: () => Promise<T>) => {
  for (let attempt = 0; attempt < 20; attempt++) {
    const locked = await withStorageLinkLock(storageId, work);
    if (locked) return locked.result;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw storageError('STORAGE_BUSY', 'The storage is being checked.');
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

const latest = (numbers: bigint[]) =>
  numbers.reduce<bigint | null>(
    (highest, number) =>
      highest === null || number > highest ? number : highest,
    null
  );

/** What changes in the storage while the server that writes is running. */
export type SignsOfLife = { number: string | null; started: string | null };

export const readSignsOfLife = async (
  storageId: string,
  linkId: string
): Promise<SignsOfLife> => {
  const external = getExternal(storageId);
  const number = latest(await listNumbers(external, linkId));
  return {
    number: number === null ? null : String(number),
    started: await external.readText(startKey(linkId)),
  };
};

export const isSameLife = (one: SignsOfLife, other: SignsOfLife) =>
  one.number === other.number && one.started === other.started;

/**
 * A server that has just started raises no number for some minutes. Until then
 * this tells the others that it is there. Only the one whose number is the
 * current one does so. It takes nothing from anyone.
 */
export const announceStart = async (storageId: string) => {
  const external = getExternal(storageId);
  const link = await database
    .selectFrom('storage_links')
    .selectAll()
    .where('storage_id', '=', storageId)
    .executeTakeFirst();
  const writer = await readStorageWriter();
  if (!link || link.stop_reason || !writer || link.writer !== writer) return;
  await assertConnected(storageId, link.link_id);
  const current = await external.readText(
    numberKey(link.link_id, BigInt(link.number))
  );
  if (current !== claimText(link.token, writer)) return;
  const text = randomUUID();
  await external.put(
    startKey(link.link_id),
    Readable.from([Buffer.from(text)]),
    text.length,
    AbortSignal.timeout(30_000)
  );
};

/**
 * Makes this server the one that changes a storage, after a move to another
 * machine, a restore, or when the proof on the disk was lost. Only an
 * administrator can say that, after looking at what a check has found.
 *
 * `checked` is what the check has seen at its beginning, and still saw some
 * minutes later. If that has changed, another server is at work, and this one
 * must not take the storage from it. A server that is running, but cannot reach
 * the storage in all that time, goes unnoticed. So the administrator has to make
 * sure that its key can no longer write.
 */
export const resumeStorage = async (
  storageId: string,
  checked: SignsOfLife & { linkId: string }
) => {
  await withLinkLock(storageId, async () => {
    if (await isWriter(storageId)) return;
    const external = getExternal(storageId);
    const linkId = await readLinkId(storageId);
    const numbers = await listNumbers(external, linkId);
    const found = await readSignsOfLife(storageId, linkId);
    if (linkId !== checked.linkId || !isSameLife(found, checked))
      throw storageError(
        'CHANGED_SINCE_CHECK',
        'The storage was changed after it was checked.'
      );
    const writer = await createStorageWriter();
    const token = randomUUID();
    const next = BigInt(found.number ?? -1) + 1n;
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
    // Whoever still counts on one of these finds that it is gone, and stops. If
    // this is cut off here, no server may write until this is done again.
    for (const number of numbers)
      await external.remove(numberKey(linkId, number));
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
    await database.transaction().execute(async (trx) => {
      // Deletions may have come due while this server could only read. They wait
      // once more, so that there is time to notice that this was a mistake.
      await sql`
        UPDATE storage_deletions SET delete_after = greatest(delete_after,
          now() + ${config.storage.transfer.keepDeletedDays} * interval '1 day')
        WHERE storage_id = ${storageId} AND deleted_at IS NULL
      `.execute(trx);
      await trx
        .insertInto('storage_links')
        .values({ storage_id: storageId, ...values })
        .onConflict((conflict) =>
          conflict.column('storage_id').doUpdateSet(values)
        )
        .execute();
    });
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
