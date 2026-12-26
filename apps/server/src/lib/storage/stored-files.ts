import { sql } from 'kysely';

import { database } from '@colanode/server/data/database';
import type { SelectUpload } from '@colanode/server/data/schema';
import { createLogger } from '@colanode/server/lib/logger';
import {
  fileStorages,
  PRIMARY_STORAGE_ID,
  storage,
} from '@colanode/server/lib/storage';

/** The columns of an upload that say where its bytes are. */
export const storedFileColumns = [
  'path',
  'storage_id',
  'object_key',
  'encryption_format',
] as const;

export type StoredFile = Pick<SelectUpload, (typeof storedFileColumns)[number]>;

const storedFileError = (code: string, message: string) =>
  Object.assign(new Error(message), { code });

/** Reads an uploaded file from the storage that its row names. */
export const readStoredFile = async (file: StoredFile) => {
  // Without this, bytes that this version cannot decrypt would be handed out
  // as if they were the file.
  if (file.encryption_format !== null)
    throw storedFileError(
      'UNKNOWN_ENCRYPTION_FORMAT',
      'The file is stored in a format that this server does not know.'
    );
  const source = fileStorages.get(file.storage_id);
  if (!source)
    throw storedFileError(
      'STORAGE_NOT_CONFIGURED',
      'The file is in a storage that this server has no configuration for.'
    );
  return source.download(file.object_key ?? file.path);
};

/**
 * Deletes the bytes of an uploaded file.
 *
 * Only from the primary storage: a server that runs on a copy of the database
 * would otherwise delete the files of the server it was copied from.
 */
export const deleteStoredFile = async (file: StoredFile) => {
  if (file.storage_id !== PRIMARY_STORAGE_ID)
    throw storedFileError(
      'STORAGE_IS_READ_ONLY',
      'Files outside the primary storage cannot be deleted.'
    );
  await storage.delete(file.object_key ?? file.path);
};

/** Files that this server cannot open as it is configured now. */
export const countUnreadableFiles = async () => {
  const rows = await database
    .selectFrom('uploads')
    .select([
      'storage_id',
      'encryption_format',
      sql<string>`count(*)`.as('files'),
    ])
    .where((eb) =>
      eb.or([
        eb('storage_id', 'not in', [...fileStorages.keys()]),
        eb('encryption_format', 'is not', null),
      ])
    )
    .groupBy(['storage_id', 'encryption_format'])
    .execute();
  return rows.map((row) => ({
    storageId: row.storage_id,
    encryptionFormat: row.encryption_format,
    files: Number(row.files),
  }));
};

export const warnAboutUnreadableFiles = async () => {
  const logger = createLogger('server:storage');
  for (const unreadable of await countUnreadableFiles())
    logger.warn(
      unreadable,
      'Uploaded files cannot be opened with the current storage configuration'
    );
};
