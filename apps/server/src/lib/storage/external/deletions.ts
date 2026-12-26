import { sql } from 'kysely';

import { database, withUploadFileLock } from '@colanode/server/data/database';
import { PRIMARY_STORAGE_ID, storage } from '@colanode/server/lib/storage';
import {
  failureName,
  isMissingFile,
} from '@colanode/server/lib/storage/read-failure';

import { externalStorages } from '.';
import { storageError } from './core';
import { claimStorage } from './link';

const batchSize = 50;
/** A reader that looked the file up before the switch has opened it by then. */
const shortestKeepMinutes = 10;

type Deletion = {
  id: string;
  storage_id: string;
  object_key: string;
  file_id: string;
};

const finish = (id: string) =>
  database
    .updateTable('storage_deletions')
    .set({ deleted_at: new Date(), last_error: null })
    .where('id', '=', id)
    .execute();

/** Whether the object may go. Null when nothing is to be deleted after all. */
const check = async (deletion: Deletion): Promise<true | null> => {
  const upload = await database
    .selectFrom('uploads')
    .select(['storage_id', 'object_key', 'path', 'size', 'stored_size'])
    .where('file_id', '=', deletion.file_id)
    .executeTakeFirst();
  if (!upload) return true;
  const key = upload.object_key ?? upload.path;
  if (upload.storage_id === deletion.storage_id && key === deletion.object_key)
    return null;
  if (deletion.storage_id !== PRIMARY_STORAGE_ID) return true;

  // The last copy on this server. The other one has to be there, in a storage
  // that is still this server's.
  if (upload.storage_id === PRIMARY_STORAGE_ID) return true;
  const external = externalStorages.get(upload.storage_id);
  if (!external || !(await claimStorage(upload.storage_id)))
    throw storageError('STORAGE_STOPPED', 'The storage must not be changed.');
  if ((await external.size(key)) !== Number(upload.stored_size ?? upload.size))
    throw storageError('COPY_MISSING', 'The copy of the file is not there.');
  return true;
};

const remove = async (deletion: Deletion) => {
  if (deletion.storage_id !== PRIMARY_STORAGE_ID) {
    const external = externalStorages.get(deletion.storage_id);
    if (!external || !(await claimStorage(deletion.storage_id)))
      throw storageError('STORAGE_STOPPED', 'The storage must not be changed.');
    return external.remove(deletion.object_key);
  }
  try {
    await storage.delete(deletion.object_key);
  } catch (error) {
    // Deleted before this server could write it down.
    if (!isMissingFile(error)) throw error;
  }
};

/**
 * Deletes what is due, one file at a time. The row is closed only afterwards,
 * so being cut off means deleting once more, which does no harm.
 */
export const runDeletions = async (
  { hurry = false }: { hurry?: boolean } = {},
  stopped?: AbortSignal
): Promise<number> => {
  // Those of a storage that this server may not change stay on the list.
  const { rows } = await sql<Deletion>`
    SELECT id, storage_id, object_key, file_id FROM storage_deletions
    WHERE deleted_at IS NULL AND next_at <= now()
      AND (storage_id = ${PRIMARY_STORAGE_ID}
        OR storage_id = ANY(${[...externalStorages.keys()]}::text[]))
      AND (delete_after <= now() OR (${hurry}::boolean
        AND storage_id = ${PRIMARY_STORAGE_ID}
        AND created_at <= now()
          - ${shortestKeepMinutes} * interval '1 minute'))
    ORDER BY delete_after LIMIT ${batchSize}
  `.execute(database);
  let deleted = 0;
  for (const deletion of rows) {
    if (stopped?.aborted) break;
    try {
      const locked = await withUploadFileLock(deletion.file_id, async () => {
        if (await check(deletion)) await remove(deletion);
        await finish(deletion.id);
        deleted++;
      });
      if (!locked) throw storageError('FILE_BUSY', 'The file is in use.');
    } catch (error) {
      await sql`
        UPDATE storage_deletions SET last_error = ${failureName(error)},
          attempts = attempts + 1,
          next_at = now() + least(360, power(2, least(attempts, 10)))
            * interval '1 minute'
        WHERE id = ${deletion.id} AND deleted_at IS NULL
      `.execute(database);
    }
  }
  return deleted;
};
