import { database, withUploadFileLock } from '@colanode/server/data/database';
import type { SelectUpload } from '@colanode/server/data/schema';
import { isMissingUpload } from '@colanode/server/lib/personal-uploads';
import { storage } from '@colanode/server/lib/storage';
import { deleteStoredFile } from '@colanode/server/lib/storage/stored-files';

export const removeUploadWhileLocked = async (upload: SelectUpload) => {
  if (!upload.uploaded_at && storage.tusStore.hasExtension('termination')) {
    try {
      await storage.tusStore.remove(upload.path);
    } catch (error) {
      if (!isMissingUpload(error)) throw error;
    }
  }
  // Some providers report missing TUS metadata even though the object exists.
  // Free its reservation only after the provider has removed the object.
  try {
    await deleteStoredFile(upload);
  } catch (error) {
    if (!isMissingUpload(error)) throw error;
  }
  await database
    .deleteFrom('uploads')
    .where('file_id', '=', upload.file_id)
    .where('upload_id', '=', upload.upload_id)
    .execute();
};

export const cleanUpload = async (
  upload: Pick<SelectUpload, 'file_id' | 'upload_id'>,
  eligible: (current: SelectUpload) => Promise<boolean> = async () => true
) => {
  const locked = await withUploadFileLock(upload.file_id, async () => {
    const current = await database
      .selectFrom('uploads')
      .selectAll()
      .where('file_id', '=', upload.file_id)
      .where('upload_id', '=', upload.upload_id)
      .executeTakeFirst();
    if (!current || !(await eligible(current))) return;
    await removeUploadWhileLocked(current);
  });
  if (!locked) throw new Error('Upload is still active; retry cleanup.');
};
