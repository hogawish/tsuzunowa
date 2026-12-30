import { sql } from 'kysely';

import { database } from '@colanode/server/data/database';
import type { SelectUpload } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import { createLogger } from '@colanode/server/lib/logger';
import {
  fileStorages,
  PRIMARY_STORAGE_ID,
  storage,
} from '@colanode/server/lib/storage';
import type { Storage } from '@colanode/server/lib/storage/core';
import { linkMarkerKey } from '@colanode/server/lib/storage/external/core';
import {
  FileDownloadNotAllowedError,
  isMissingFile,
} from '@colanode/server/lib/storage/read-failure';
import {
  isViewableType,
  passViewableFile,
} from '@colanode/server/lib/storage/viewable-files';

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

declare const checked: unique symbol;

/**
 * Proof that somebody checked who a file is read for, and what for. Reading
 * without it does not compile, so that no way out of the server is forgotten.
 */
export type FileAccess = {
  readonly [checked]: true;
  readonly allowed: 'any' | { viewableAs: string };
};

/** For those who decide it: `authorizeFileRead`, and the static export. */
export const grantFileAccess = (allowed: FileAccess['allowed']) =>
  ({ allowed }) as FileAccess;

const downloadFrom = async (
  source: Pick<Storage, 'download'>,
  file: StoredFile
) => {
  try {
    return await source.download(file.object_key ?? file.path);
  } catch (error) {
    if (file.storage_id === PRIMARY_STORAGE_ID || !isMissingFile(error))
      throw error;
    // Nothing is found either where a file server is not mounted. Clients
    // would give the file up for good.
    try {
      (await source.download(linkMarkerKey)).stream.destroy();
    } catch {
      throw storedFileError(
        'STORAGE_NOT_CONNECTED',
        'The storage that holds the file is not there.'
      );
    }
    throw error;
  }
};

/** Reads an uploaded file from the storage that its row names. */
export const readStoredFile = async (file: StoredFile, access: FileAccess) => {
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
  if (access.allowed !== 'any' && !isViewableType(access.allowed.viewableAs))
    throw new FileDownloadNotAllowedError();
  const download = await downloadFrom(source, file);
  if (access.allowed === 'any') return download;
  const stream = await passViewableFile(
    download.stream,
    access.allowed.viewableAs
  );
  if (!stream) throw new FileDownloadNotAllowedError();
  return { ...download, stream };
};

/**
 * Deletes the bytes of an uploaded file from the primary storage. Those in
 * another one are left for `deleteUploadRow` to list, because a server that
 * runs on a copy of the database must not touch them.
 */
export const deleteStoredFile = async (file: StoredFile) => {
  if (file.storage_id === PRIMARY_STORAGE_ID)
    await storage.delete(file.object_key ?? file.path);
};

/**
 * Deletes the row of an uploaded file. If the file is in another storage by
 * then, the same statement lists what is there for deletion, and lets the copy
 * that was still kept on this server go at once.
 */
export const deleteUploadRow = async (fileId: string, uploadId: string) => {
  await sql`
    WITH gone AS (
      DELETE FROM uploads
      WHERE file_id = ${fileId} AND upload_id = ${uploadId}
      RETURNING *
    ), moved AS (
      SELECT * FROM gone WHERE storage_id <> ${PRIMARY_STORAGE_ID}
    ), kept_copy AS (
      UPDATE storage_deletions SET delete_after = now()
      WHERE storage_id = ${PRIMARY_STORAGE_ID} AND deleted_at IS NULL
        AND file_id IN (SELECT file_id FROM moved)
    )
    INSERT INTO storage_deletions (storage_id, object_key, file_id,
      version_id, workspace_id, reason, delete_after)
    SELECT storage_id, coalesce(object_key, path), file_id, version_id,
      workspace_id, 'file_deleted',
      now() + ${config.storage.transfer.keepDeletedDays} * interval '1 day'
    FROM moved
    ON CONFLICT (storage_id, object_key) DO NOTHING
  `.execute(database);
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
