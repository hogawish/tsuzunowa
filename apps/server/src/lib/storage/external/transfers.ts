import { createHash, randomUUID } from 'node:crypto';
import { type Readable, Transform } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';

import { sql } from 'kysely';

import { database, withUploadFileLock } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { PRIMARY_STORAGE_ID, storage } from '@colanode/server/lib/storage';
import { failureName } from '@colanode/server/lib/storage/read-failure';

import { externalStorages } from '.';
import { type ExternalStorage, storageError } from './core';
import { assertConnected, claimStorageAgain } from './link';
import { decideStorage, readStorageSettings } from './settings';

const leaseMs = 5 * 60_000;
/**
 * A copy that moves no byte for this long is given up and tried again. A file
 * server may take in a large file at once and then write it out for minutes,
 * so the time grows with the file: by a second for every 2 MB.
 */
const stalledMs = (size: number) => 2 * 60_000 + size / 2000;
const longestWaitMinutes = 6 * 60;

export type Transfer = {
  id: string;
  file_id: string;
  upload_id: string;
  version_id: string;
  workspace_id: string;
  to_storage_id: string;
  object_key: string;
  status: 'pending' | 'copied';
  size: string;
  sha256: string | null;
  lease_id: string;
};

/**
 * Applies the rules to uploads that have finished, once for each. Changing the
 * rules later does not move a file.
 */
export const decideUploads = async () => {
  const { enabled, enabledAt, rules } = await readStorageSettings();
  if (!enabled || !enabledAt) return 0;
  return database.transaction().execute(async (trx) => {
    const uploads = await trx
      .selectFrom('uploads')
      .innerJoin('workspaces', 'workspaces.id', 'uploads.workspace_id')
      .selectAll('uploads')
      .select('workspaces.kind')
      .where('uploads.uploaded_at', '>=', enabledAt)
      .where('uploads.storage_decided_at', 'is', null)
      .where('uploads.storage_id', '=', PRIMARY_STORAGE_ID)
      .orderBy('uploads.uploaded_at')
      .limit(200)
      .forUpdate('uploads')
      .skipLocked()
      .execute();
    if (!uploads.length) return 0;

    const moves = uploads.flatMap((upload) => {
      const target = decideStorage(rules, upload, upload.kind === 'personal');
      if (target === PRIMARY_STORAGE_ID) return [];
      const id = randomUUID();
      // The name that people gave the file stays out of the storage.
      const extension = /\.[A-Za-z0-9]{1,16}$/.exec(upload.path)?.[0] ?? '';
      return {
        id,
        file_id: upload.file_id,
        upload_id: upload.upload_id,
        version_id: upload.version_id,
        workspace_id: upload.workspace_id,
        from_storage_id: PRIMARY_STORAGE_ID,
        to_storage_id: target,
        object_key: `files/${upload.workspace_id}/${upload.file_id}_${upload.version_id}_${id}${extension}`,
        size: String(upload.size),
      };
    });
    if (moves.length)
      await trx.insertInto('storage_transfers').values(moves).execute();
    await trx
      .updateTable('uploads')
      .set({ storage_decided_at: new Date() })
      .where(
        'file_id',
        'in',
        uploads.map((upload) => upload.file_id)
      )
      .execute();
    return uploads.length;
  });
};

/** Takes the next file to move to one of these storages, for this process. */
export const takeTransfer = async (
  storageIds: string[]
): Promise<Transfer | null> => {
  if (!storageIds.length) return null;
  const { rows } = await sql<Transfer>`
    UPDATE storage_transfers SET lease_id = ${randomUUID()},
      lease_until = now() + ${leaseMs} * interval '1 millisecond'
    WHERE id = (
      SELECT id FROM storage_transfers
      WHERE status IN ('pending', 'copied') AND next_at <= now()
        AND (lease_until IS NULL OR lease_until < now())
        AND to_storage_id = ANY(${storageIds}::text[])
      ORDER BY next_at LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    RETURNING *
  `.execute(database);
  return rows[0] ?? null;
};

const lost = () =>
  storageError('LEASE_LOST', 'Another process has taken over this file.');

/** Changes a transfer only while this process still holds it. */
const change = async (transfer: Transfer, set: ReturnType<typeof sql>) => {
  const { rows } = await sql`
    UPDATE storage_transfers SET ${set}
    WHERE id = ${transfer.id} AND lease_id = ${transfer.lease_id}
    RETURNING id
  `.execute(database);
  if (!rows.length) throw lost();
};

/** Counts and hashes what passes, and reports that something did. */
const measure = (size: number, onProgress: () => void) => {
  const hash = createHash('sha256');
  let bytes = 0;
  const wrong = () =>
    storageError('SIZE_MISMATCH', 'The file does not have its recorded size.');
  const stream = new Transform({
    transform(chunk: Buffer, _, done) {
      bytes += chunk.length;
      if (bytes > size) return done(wrong());
      hash.update(chunk);
      onProgress();
      done(null, chunk);
    },
    flush(done) {
      done(bytes === size ? null : wrong());
    },
  });
  return { stream, digest: () => hash.digest('hex') };
};

const digestOf = async (
  source: Readable,
  size: number,
  onProgress: () => void
) => {
  const measured = measure(size, onProgress);
  await pipeline(source, measured.stream, async (chunks) => {
    for await (const chunk of chunks) void chunk;
  });
  return measured.digest();
};

/** Copies the file and reads it back, so that what is there is what was sent. */
const copy = async (
  transfer: Transfer,
  path: string,
  external: ExternalStorage,
  stopped: AbortSignal
) => {
  const size = Number(transfer.size);
  const abort = new AbortController();
  const signal = AbortSignal.any([stopped, abort.signal]);
  let stalled = setTimeout(() => undefined, 0);
  const onProgress = () => {
    clearTimeout(stalled);
    stalled = setTimeout(
      () => abort.abort(storageError('STALLED', 'The copy stopped moving.')),
      stalledMs(size)
    );
  };
  onProgress();
  const lease = setInterval(
    () =>
      void change(
        transfer,
        sql`lease_until = now() + ${leaseMs} * interval '1 millisecond'`
      ).catch((error) => abort.abort(error)),
    leaseMs / 5
  );
  try {
    const { stream } = await storage.download(path);
    const sent = measure(size, onProgress);
    let sourceError: unknown;
    const fail = (error: unknown) => {
      sourceError ??= error;
    };
    stream.on('error', (error) => {
      fail(error);
      sent.stream.destroy(error);
    });
    sent.stream.on('error', fail);
    try {
      await external.put(
        transfer.object_key,
        stream.pipe(sent.stream),
        size,
        signal
      );
      // A storage may answer as soon as it has every byte. What was sent is
      // only known, and checked, once the file has ended here as well.
      await finished(sent.stream, { readable: false, signal });
    } catch (error) {
      // What the storage says about a broken stream hides the cause.
      throw signal.aborted ? signal.reason : (sourceError ?? error);
    } finally {
      stream.destroy();
    }
    const digest = sent.digest();
    onProgress();
    const stored = await digestOf(
      await external.read(transfer.object_key, signal),
      size,
      onProgress
    );
    if (stored !== digest)
      throw storageError(
        'CONTENT_MISMATCH',
        'The copy is not the same as the file.'
      );
    return digest;
  } catch (error) {
    throw signal.aborted ? signal.reason : error;
  } finally {
    clearTimeout(stalled);
    clearInterval(lease);
  }
};

const cancel = (transfer: Transfer) =>
  database.transaction().execute(async (trx) => {
    const { rows } = await sql`
      UPDATE storage_transfers SET status = 'cancelled', finished_at = now(),
        lease_id = NULL, lease_until = NULL
      WHERE id = ${transfer.id} AND lease_id = ${transfer.lease_id}
      RETURNING id
    `.execute(trx);
    if (!rows.length) throw lost();
    // Nothing has ever pointed to the copy, so it need not be kept.
    await trx
      .insertInto('storage_deletions')
      .values({
        storage_id: transfer.to_storage_id,
        object_key: transfer.object_key,
        file_id: transfer.file_id,
        version_id: transfer.version_id,
        workspace_id: transfer.workspace_id,
        reason: 'move_cancelled',
        delete_after: new Date(),
      })
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  });

const findUpload = (transfer: Transfer) =>
  database
    .selectFrom('uploads')
    .select(['path', 'object_key'])
    .where('file_id', '=', transfer.file_id)
    .where('upload_id', '=', transfer.upload_id)
    .where('version_id', '=', transfer.version_id)
    .where('storage_id', '=', PRIMARY_STORAGE_ID)
    .where('uploaded_at', 'is not', null)
    .executeTakeFirst();

/** Points the file to the copy, unless it was deleted in the meantime. */
const switchOver = async (transfer: Transfer): Promise<void> =>
  database.transaction().execute(async (trx) => {
    const { rows: held } = await sql`
      UPDATE storage_transfers SET status = 'done', finished_at = now(),
        last_error = NULL, lease_id = NULL, lease_until = NULL
      WHERE id = ${transfer.id} AND lease_id = ${transfer.lease_id}
      RETURNING id
    `.execute(trx);
    if (!held.length) throw lost();
    // The previous place has to come from the row that is being changed.
    const upload = await trx
      .selectFrom('uploads')
      .select(['path', 'object_key'])
      .where('file_id', '=', transfer.file_id)
      .where('upload_id', '=', transfer.upload_id)
      .where('version_id', '=', transfer.version_id)
      .where('storage_id', '=', PRIMARY_STORAGE_ID)
      .forUpdate()
      .executeTakeFirst();
    // Undoes the change above. The next run finds the file gone.
    if (!upload) throw storageError('FILE_CHANGED', 'The file was deleted.');
    await trx
      .updateTable('uploads')
      .set({
        storage_id: transfer.to_storage_id,
        object_key: transfer.object_key,
        stored_size: transfer.size,
      })
      .where('file_id', '=', transfer.file_id)
      .execute();
    await sql`
      INSERT INTO storage_deletions (storage_id, object_key, file_id,
        version_id, workspace_id, reason, delete_after)
      VALUES (${PRIMARY_STORAGE_ID}, ${upload.object_key ?? upload.path},
        ${transfer.file_id}, ${transfer.version_id}, ${transfer.workspace_id},
        'moved',
        now() + ${config.storage.transfer.keepCopyHours} * interval '1 hour')
      ON CONFLICT (storage_id, object_key) DO UPDATE SET
        reason = excluded.reason, delete_after = excluded.delete_after,
        attempts = 0, next_at = now(), last_error = NULL, deleted_at = NULL
    `.execute(trx);
  });

/** Errors that trying again cannot mend. The file stays on the server. */
const finalErrors = new Set(['SIZE_MISMATCH', 'FILE_TOO_LARGE']);

/**
 * Moves one file. Any step can be cut off: the row says how far it got, and
 * until the last one the file is read from the server as before.
 */
export const runTransfer = async (
  transfer: Transfer,
  stopped: AbortSignal
): Promise<void> => {
  const external = externalStorages.get(transfer.to_storage_id);
  try {
    if (!external)
      throw storageError('STORAGE_NOT_CONFIGURED', 'The storage is unknown.');
    const upload = await findUpload(transfer);
    if (!upload) return await cancel(transfer);

    const linkId = await claimStorageAgain(transfer.to_storage_id);
    if (!linkId)
      throw storageError('STORAGE_STOPPED', 'The storage must not be changed.');
    // The claim may be from before the storage went away.
    await assertConnected(transfer.to_storage_id, linkId);
    if (
      transfer.status !== 'copied' ||
      (await external.size(transfer.object_key)) !== Number(transfer.size)
    ) {
      const sha256 = await copy(
        transfer,
        upload.object_key ?? upload.path,
        external,
        stopped
      );
      await change(transfer, sql`status = 'copied', sha256 = ${sha256}`);
    }
    // A directory that was unmounted during the copy took the copy itself.
    await assertConnected(transfer.to_storage_id, linkId);
    if (!(await claimStorageAgain(transfer.to_storage_id)))
      throw storageError('STORAGE_STOPPED', 'The storage must not be changed.');

    const switched = await withUploadFileLock(transfer.file_id, () =>
      switchOver(transfer)
    );
    if (!switched) throw storageError('FILE_BUSY', 'The file is in use.');
  } catch (error) {
    const code = failureName(error);
    if (code === 'LEASE_LOST') return;
    const paused = stopped.aborted || code === 'STORAGE_STOPPED';
    await change(
      transfer,
      sql`lease_id = NULL, lease_until = NULL, last_error = ${code},
        status = CASE WHEN ${finalErrors.has(code)}::boolean THEN 'failed'
          WHEN ${code === 'CONTENT_MISMATCH'}::boolean THEN 'pending'
          ELSE status END,
        finished_at = CASE WHEN ${finalErrors.has(code)}::boolean
          THEN now() END,
        attempts = attempts + ${paused ? 0 : 1}::int,
        next_at = now() + ${paused ? 0 : 1}::int
          * least(${longestWaitMinutes}::int, power(2, least(attempts, 10)))
          * interval '1 minute'`
    ).catch((failure) => {
      if (failureName(failure) !== 'LEASE_LOST') throw failure;
    });
    if (finalErrors.has(code)) await dropCopy(transfer);
  }
};

/** Clears away what a move that was given up may have left. */
const dropCopy = (transfer: Transfer) =>
  database
    .insertInto('storage_deletions')
    .values({
      storage_id: transfer.to_storage_id,
      object_key: transfer.object_key,
      file_id: transfer.file_id,
      version_id: transfer.version_id,
      workspace_id: transfer.workspace_id,
      reason: 'move_cancelled',
      delete_after: new Date(),
    })
    .onConflict((conflict) => conflict.doNothing())
    .execute();
