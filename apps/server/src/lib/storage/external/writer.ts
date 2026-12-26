import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { config } from '@colanode/server/lib/config';

import { storageError } from './core';

const fileName = 'storage-writer.json';

/** Differs for a copy of the file, but not after a rename or a restart. */
const placeOf = async (file: fs.FileHandle) => {
  const { ino, birthtimeNs } = await file.stat({ bigint: true });
  return `${ino}:${birthtimeNs}`;
};

const directoryOrThrow = () => {
  const { identityDirectory } = config.storage.transfer;
  if (!identityDirectory)
    throw storageError(
      'NO_IDENTITY_DIRECTORY',
      'The server configuration has no storage.transfer.identityDirectory.'
    );
  return identityDirectory;
};

/**
 * Who this server is towards the external storages, or null when nobody has
 * confirmed yet that it may change them.
 *
 * The secret behind it is on the disk of the server only. The database holds
 * nothing but its hash, so that a copy of the database does not make a second
 * server that may write. A file that was copied along does not count either.
 */
export const readStorageWriter = async (): Promise<string | null> => {
  const { identityDirectory } = config.storage.transfer;
  if (!identityDirectory) return null;
  let file: fs.FileHandle;
  try {
    file = await fs.open(path.join(identityDirectory, fileName));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const text = await file.readFile('utf8');
    const [secret, place] = text.trim().split(' ');
    if (!secret || place !== (await placeOf(file))) return null;
    return createHash('sha256').update(secret).digest('hex');
  } finally {
    await file.close();
  }
};

/** Only for when an administrator says that this server is the one to write. */
export const createStorageWriter = async (): Promise<string> => {
  const directory = directoryOrThrow();
  const known = await readStorageWriter();
  if (known) return known;
  await fs.mkdir(directory, { recursive: true });
  const partial = path.join(directory, `${fileName}.${randomUUID()}`);
  try {
    const file = await fs.open(partial, 'wx', 0o600);
    try {
      await file.writeFile(`${randomUUID()} ${await placeOf(file)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(partial, path.join(directory, fileName));
  } catch (error) {
    await fs.rm(partial, { force: true }).catch(() => undefined);
    throw error;
  }
  const created = await readStorageWriter();
  if (!created)
    throw storageError(
      'IDENTITY_NOT_KEPT',
      'The identity directory does not keep files as they are.'
    );
  return created;
};
