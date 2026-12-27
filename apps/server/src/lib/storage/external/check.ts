import { randomUUID } from 'node:crypto';

import { sql } from 'kysely';

import type { StorageCheckReport } from '@colanode/core';
import { database, withUploadFileLock } from '@colanode/server/data/database';
import { createLogger } from '@colanode/server/lib/logger';
import { PRIMARY_STORAGE_ID, storage } from '@colanode/server/lib/storage';
import {
  failureName,
  isMissingFile,
} from '@colanode/server/lib/storage/read-failure';

import { externalStorages } from '.';
import { type ExternalStorage, type StoredObject, storageError } from './core';
import {
  isSameLife,
  isWriter,
  readLinkId,
  readSignsOfLife,
  resumeStorage,
} from './link';

const logger = createLogger('server:storage:check');

const batchSize = 500;
const aliveMs = 20_000;
/** After this long without a sign of life, a check was cut off. */
const cutOffMs = 90_000;

/**
 * How long a server that may not write looks for signs of another one that
 * does. That one raises the number every minute, but only three minutes after
 * it was started.
 */
export const checkTimes = { watchMs: 4 * 60_000 + 15_000 };

/** The names that this server gives to files outside. Leaves all else alone. */
const objectName =
  /^files\/([^/]+)\/([^/_]+)_([^/_]+)_([0-9a-f-]{36})(?:\.[A-Za-z0-9]{1,16})?$/;

type Run = { storageId: string; runId: string };

/** Starts the work unless something is running for this storage already. */
const start = async (
  storageId: string,
  task: 'check' | 'repair'
): Promise<Run | null> => {
  const runId = randomUUID();
  const idle = sql`(storage_checks.task IS NULL OR storage_checks.alive_at
    < now() - ${cutOffMs} * interval '1 millisecond')`;
  const { rows } =
    task === 'check'
      ? await sql`
          INSERT INTO storage_checks (storage_id, task, run_id, alive_at,
            started_at)
          VALUES (${storageId}, 'check', ${runId}, now(), now())
          ON CONFLICT (storage_id) DO UPDATE SET task = 'check',
            run_id = excluded.run_id, alive_at = now(), started_at = now(),
            objects = 0, finished_at = NULL, last_error = NULL,
            link_id = NULL, number = NULL, started = NULL,
            other_server = false,
            foreign_files = false, report = NULL
          WHERE ${idle}
          RETURNING storage_id`.execute(database)
      : await sql`
          UPDATE storage_checks SET task = 'repair', run_id = ${runId},
            alive_at = now(), last_error = NULL
          WHERE storage_id = ${storageId} AND finished_at IS NOT NULL
            AND ${idle}
          RETURNING storage_id`.execute(database);
  return rows.length ? { storageId, runId } : null;
};

/** Changes the row only while this run is the current one. */
const change = async (
  { storageId, runId }: Run,
  set: ReturnType<typeof sql>
) => {
  const { rows } = await sql`
    UPDATE storage_checks SET ${set}
    WHERE storage_id = ${storageId} AND run_id = ${runId}
    RETURNING storage_id
  `.execute(database);
  if (!rows.length)
    throw storageError('CUT_OFF', 'Another process has taken over.');
};

const inBatches = async function* <T>(items: AsyncIterable<T>) {
  let batch: T[] = [];
  for await (const item of items) {
    batch.push(item);
    if (batch.length < batchSize) continue;
    yield batch;
    batch = [];
  }
  if (batch.length) yield batch;
};

const isOnServer = async (path: string) => {
  try {
    (await storage.download(path)).stream.destroy();
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
};

const compare = async (run: Run, external: ExternalStorage) => {
  const { storageId } = run;
  const none = () => ({ files: 0, bytes: 0 });
  const report: StorageCheckReport = {
    inPlace: none(),
    waiting: none(),
    unknown: none(),
  };
  const count = (kind: keyof StorageCheckReport, size: number) => {
    report[kind].files++;
    report[kind].bytes += size;
  };
  const seen = new Set<string>();
  let objects = 0;
  let known = false;

  await database
    .deleteFrom('storage_check_files')
    .where('storage_id', '=', storageId)
    .execute();
  const note = (kind: 'lost' | 'found', fileId: string, key: string) =>
    database
      .insertInto('storage_check_files')
      .values({ storage_id: storageId, file_id: fileId, kind, object_key: key })
      .onConflict((conflict) => conflict.doNothing())
      .execute();

  const classify = async (found: (StoredObject & { name: string[] })[]) => {
    const keys = found.map(({ key }) => key);
    const [uploads, deletions, transfers, workspaces] = await Promise.all([
      database
        .selectFrom('uploads')
        .selectAll()
        .where('file_id', 'in', [...new Set(found.map((o) => o.name[2]!))])
        .execute(),
      database
        .selectFrom('storage_deletions')
        .select('object_key')
        .where('storage_id', '=', storageId)
        .where('object_key', 'in', keys)
        .where('deleted_at', 'is', null)
        .execute(),
      database
        .selectFrom('storage_transfers')
        .select('object_key')
        .where('id', 'in', [...new Set(found.map((o) => o.name[4]!))])
        .where('status', 'in', ['pending', 'copied'])
        .execute(),
      known
        ? []
        : database
            .selectFrom('workspaces')
            .select('id')
            .where('id', 'in', [...new Set(found.map((o) => o.name[1]!))])
            .limit(1)
            .execute(),
    ]);
    known ||= workspaces.length > 0;
    const files = new Map(uploads.map((upload) => [upload.file_id, upload]));
    const listed = new Set(deletions.map((row) => row.object_key));
    const moving = new Set(transfers.map((row) => row.object_key));
    for (const { key, size, name } of found) {
      const upload = files.get(name[2]!);
      if (upload?.storage_id === storageId && upload.object_key === key) {
        seen.add(key);
        if (size === Number(upload.stored_size ?? upload.size))
          count('inPlace', size);
        else await note('lost', upload.file_id, key);
      } else if (listed.has(key)) count('waiting', size);
      else if (
        upload?.uploaded_at &&
        upload.storage_id === PRIMARY_STORAGE_ID &&
        upload.version_id === name[3] &&
        Number(upload.size) === size &&
        !(await isOnServer(upload.object_key ?? upload.path))
      )
        await note('found', upload.file_id, key);
      // One that is being moved right now is neither.
      else if (!moving.has(key)) count('unknown', size);
    }
  };

  for await (const batch of inBatches(external.list('files/'))) {
    const found = batch.flatMap((object) => {
      const name = objectName.exec(object.key);
      return name ? [{ ...object, name: [...name] }] : [];
    });
    if (found.length) await classify(found);
    objects += found.length;
    await change(run, sql`objects = ${objects}`);
  }

  // Asked once more, because files may have come or gone since the listing.
  for (let after = ''; ; ) {
    const rows = await database
      .selectFrom('uploads')
      .select(['file_id', 'object_key', 'path', 'size', 'stored_size'])
      .where('storage_id', '=', storageId)
      .where('file_id', '>', after)
      .orderBy('file_id')
      .limit(batchSize)
      .execute();
    for (const row of rows) {
      const key = row.object_key ?? row.path;
      if (seen.has(key)) continue;
      const size = await external.size(key);
      if (size !== null && size === Number(row.stored_size ?? row.size))
        count('inPlace', size);
      else await note('lost', row.file_id, key);
    }
    if (rows.length < batchSize) break;
    after = rows[rows.length - 1]!.file_id;
  }
  return { report, foreign: objects > 0 && !known };
};

const check = async (run: Run) => {
  const { storageId } = run;
  const external = externalStorages.get(storageId)!;
  const began = Date.now();
  const linkId = await readLinkId(storageId);
  const writes = await isWriter(storageId);
  const signs = await readSignsOfLife(storageId, linkId);
  const { report, foreign } = await compare(run, external);
  let other = false;
  if (!writes) {
    const left = checkTimes.watchMs - (Date.now() - began);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, left)));
    other = !isSameLife(await readSignsOfLife(storageId, linkId), signs);
  }
  // If a file server was unmounted meanwhile, everything looked lost.
  if ((await readLinkId(storageId)) !== linkId)
    throw storageError('STORAGE_NOT_CONNECTED', 'The storage has changed.');
  await change(
    run,
    sql`task = NULL, finished_at = now(), link_id = ${linkId},
      number = ${signs.number}, started = ${signs.started},
      other_server = ${other}, foreign_files = ${foreign},
      report = ${JSON.stringify(report)}::jsonb`
  );
};

/**
 * Points files that are no longer on this server to their copy in the storage.
 * Changes the database only, so it does no harm on any server.
 */
const repair = async (run: Run) => {
  const { storageId } = run;
  const external = externalStorages.get(storageId)!;
  await readLinkId(storageId);
  const found = await database
    .selectFrom('storage_check_files')
    .select(['file_id', 'object_key'])
    .where('storage_id', '=', storageId)
    .where('kind', '=', 'found')
    .orderBy('file_id')
    .execute();
  for (const { file_id: fileId, object_key: key } of found) {
    const locked = await withUploadFileLock(fileId, async () => {
      const upload = await database
        .selectFrom('uploads')
        .selectAll()
        .where('file_id', '=', fileId)
        .where('storage_id', '=', PRIMARY_STORAGE_ID)
        .where('version_id', '=', objectName.exec(key)![3]!)
        .executeTakeFirst();
      const fits =
        upload &&
        (await external.size(key)) === Number(upload.size) &&
        !(await isOnServer(upload.object_key ?? upload.path));
      await database.transaction().execute(async (trx) => {
        if (fits) {
          await trx
            .updateTable('uploads')
            .set({
              storage_id: storageId,
              object_key: key,
              stored_size: String(upload.size),
              storage_decided_at: upload.storage_decided_at ?? new Date(),
            })
            .where('file_id', '=', fileId)
            .where('upload_id', '=', upload.upload_id)
            .execute();
          // It had been on its way there when the backup was made.
          await trx
            .updateTable('storage_transfers')
            .set({ status: 'done', finished_at: new Date(), last_error: null })
            .where('file_id', '=', fileId)
            .where('object_key', '=', key)
            .where('status', 'in', ['pending', 'copied'])
            .execute();
          await sql`UPDATE storage_checks SET report = jsonb_set(jsonb_set(
              report, '{inPlace,files}',
              to_jsonb((report#>>'{inPlace,files}')::bigint + 1)),
              '{inPlace,bytes}',
              to_jsonb((report#>>'{inPlace,bytes}')::bigint
                + ${String(upload.size)}::bigint))
            WHERE storage_id = ${storageId}`.execute(trx);
        }
        await trx
          .deleteFrom('storage_check_files')
          .where('storage_id', '=', storageId)
          .where('file_id', '=', fileId)
          .execute();
      });
    });
    if (!locked) throw storageError('FILE_BUSY', 'The file is in use.');
  }
  await change(run, sql`task = NULL`);
};

const running = new Set<Promise<void>>();
/** For tests: resolves when nothing runs in this process any more. */
export const checksDone = () => Promise.all(running);

/** Starts the work in the background. False when something runs already. */
const begin = async (
  storageId: string,
  task: 'check' | 'repair',
  work: (run: Run) => Promise<void>
) => {
  if (!externalStorages.has(storageId))
    throw storageError('STORAGE_NOT_CONFIGURED', 'The storage is unknown.');
  const run = await start(storageId, task);
  if (!run && task === 'repair') {
    const { rows } = await sql`SELECT 1 FROM storage_checks
      WHERE storage_id = ${storageId} AND finished_at IS NOT NULL`.execute(
      database
    );
    if (!rows.length)
      throw storageError('NOT_CHECKED', 'The storage was not checked.');
  }
  if (!run) return false;
  const alive = setInterval(
    () => void change(run, sql`alive_at = now()`).catch(() => undefined),
    aliveMs
  ).unref();
  const ended = work(run)
    .catch(async (error) => {
      const code = failureName(error);
      logger.warn({ storageId, task, storageError: code }, 'It was given up');
      if (code !== 'CUT_OFF')
        await change(run, sql`task = NULL, last_error = ${code}`);
    })
    .catch(() => undefined)
    .finally(() => {
      clearInterval(alive);
      running.delete(ended);
    });
  running.add(ended);
  return true;
};

/**
 * Compares a storage with the database. Only reads from the storage. For an
 * administrator, above all after the database was restored from a backup.
 */
export const startStorageCheck = (storageId: string) =>
  begin(storageId, 'check', check);

export const startStorageRepair = (storageId: string) =>
  begin(storageId, 'repair', repair);

export type StorageCheck = {
  storageId: string;
  state: 'running' | 'cut_off' | 'done';
  task: 'check' | 'repair' | null;
  objects: number;
  startedAt: Date;
  finishedAt: Date | null;
  error: string | null;
  otherServer: boolean;
  foreign: boolean;
  report: StorageCheckReport | null;
  linkId: string | null;
  number: string | null;
  started: string | null;
};

export const readStorageChecks = async (): Promise<StorageCheck[]> => {
  const { rows } = await sql<StorageCheck>`
    SELECT storage_id AS "storageId", task, objects,
      CASE WHEN task IS NULL THEN 'done'
        WHEN alive_at < now() - ${cutOffMs} * interval '1 millisecond'
        THEN 'cut_off' ELSE 'running' END AS state,
      started_at AS "startedAt", finished_at AS "finishedAt",
      last_error AS error, other_server AS "otherServer",
      foreign_files AS foreign, report, link_id AS "linkId",
      number::text AS number, started
    FROM storage_checks
  `.execute(database);
  return rows;
};

/** Why a server that may not write cannot start to, going by the last check. */
export const resumeProblem = (
  check: StorageCheck | undefined,
  found: number
): string | null => {
  if (!check?.finishedAt) return 'NOT_CHECKED';
  if (check.state === 'running') return 'CHECK_IS_RUNNING';
  if (check.otherServer) return 'NUMBER_IS_TAKEN';
  if (check.foreign) return 'LINKED_TO_ANOTHER_SERVER';
  return found > 0 ? 'NOT_REPAIRED' : null;
};

/**
 * `originalCannotWrite` is what an administrator says about the server that wrote
 * until now. A storage that stays quiet does not prove it, and this server has no
 * way to find out. It never outweighs a sign that another server is at work.
 */
export const resumeCheckedStorage = async (
  storageId: string,
  { originalCannotWrite }: { originalCannotWrite?: boolean } = {}
) => {
  const check = (await readStorageChecks()).find(
    (check) => check.storageId === storageId
  );
  const found = await database
    .selectFrom('storage_check_files')
    .select('file_id')
    .where('storage_id', '=', storageId)
    .where('kind', '=', 'found')
    .executeTakeFirst();
  const problem = resumeProblem(check, found ? 1 : 0);
  if (problem || !check?.linkId)
    throw storageError(problem ?? 'NOT_CHECKED', 'It cannot be resumed.');
  if (!originalCannotWrite)
    throw storageError(
      'ORIGINAL_NOT_RULED_OUT',
      'Nobody has said that the original server can no longer write.'
    );
  await resumeStorage(storageId, {
    linkId: check.linkId,
    number: check.number,
    started: check.started,
  });
};
