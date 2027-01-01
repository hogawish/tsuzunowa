import { stat, statfs } from 'node:fs/promises';
import path from 'node:path';

import { sql, type Kysely } from 'kysely';

import type { UsageOverview } from '@colanode/core';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { mapWithLimit } from '@colanode/server/lib/access-monitor/access';
import { config } from '@colanode/server/lib/config';
import { PRIMARY_STORAGE_ID } from '@colanode/server/lib/config/storage';
import { resolveStoragePath } from '@colanode/server/lib/storage/paths';

import { checkLevel } from './limits';
import {
  type DatabaseRights,
  emptyReading,
  readDatabaseRights,
  type Reading,
  readText,
} from './sources';

type Db = Kysely<DatabaseSchema>;
type StorageUse = UsageOverview['storage'];

const readFiles = async (db: Db) => {
  const { rows } = await sql<
    Record<
      | 'files'
      | 'bytes'
      | 'movedFiles'
      | 'movedBytes'
      | 'copyBytes'
      | 'trashFiles'
      | 'trashBytes',
      number
    >
  >`/* usage */
    SELECT count(*) FILTER (WHERE here)::float8 AS "files",
      coalesce(sum(size) FILTER (WHERE here), 0)::float8 AS "bytes",
      count(*) FILTER (WHERE NOT here)::float8 AS "movedFiles",
      coalesce(sum(size) FILTER (WHERE NOT here), 0)::float8 AS "movedBytes",
      coalesce(sum(size) FILTER (WHERE NOT here AND EXISTS (
        SELECT 1 FROM storage_deletions d
        WHERE d.file_id = u.file_id AND d.deleted_at IS NULL
          AND d.storage_id = ${PRIMARY_STORAGE_ID}
      )), 0)::float8 AS "copyBytes",
      count(*) FILTER (WHERE deleted)::float8 AS "trashFiles",
      coalesce(sum(size) FILTER (WHERE deleted), 0)::float8 AS "trashBytes"
    FROM (SELECT file_id, size, storage_id = ${PRIMARY_STORAGE_ID} AS here,
        EXISTS (SELECT 1 FROM deleted_nodes
          WHERE id = uploads.file_id) AS deleted
      FROM uploads WHERE uploaded_at IS NOT NULL) u
  `.execute(db);
  return rows[0]!;
};

/** The size of an upload grows on the disk. Its record has the final one. */
const readUploading = async (db: Db): Promise<StorageUse['uploading']> => {
  const { rows } = await sql<{ path: string }>`/* usage */
    SELECT path FROM uploads WHERE uploaded_at IS NULL
  `.execute(db);
  const { provider } = config.storage;
  if (provider.type !== 'file') return { files: rows.length, bytes: null };
  const sizes = await mapWithLimit(rows, async (row) => {
    const file = resolveStoragePath(provider.directory, row.path);
    if (!file) return 0;
    return stat(file).then(
      ({ size }) => size,
      (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? 0 : null)
    );
  });
  return {
    files: rows.length,
    // One that cannot be read makes the sum unknown.
    bytes: sizes.includes(null)
      ? null
      : sizes.reduce<number>((sum, size) => sum + size!, 0),
  };
};

const readDatabaseFiles = async (db: Db, rights: DatabaseRights) => {
  const { rows } = await sql<StorageUse['database']>`/* usage */ SELECT
    ${rights.wal ? sql`(SELECT sum(size) FROM pg_ls_waldir())::float8` : sql`NULL`} AS "logBytes",
    pg_database_size(current_database())::float8 AS "bytes",
    coalesce((SELECT sum(pg_indexes_size(oid)) FROM pg_class
      WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace
    ), 0)::float8 AS "indexBytes"
  `.execute(db);
  return rows[0]!;
};

/** What this Tsuzunowa takes up, place by place. */
export const readStorageUse = async (
  db: Db,
  rights: DatabaseRights
): Promise<StorageUse> => {
  const [files, uploading, database] = await Promise.all([
    readFiles(db),
    readUploading(db),
    readDatabaseFiles(db, rights),
  ]);
  return {
    type: config.storage.provider.type,
    attachments: { files: files.files, bytes: files.bytes },
    uploading,
    copyBytes: files.copyBytes,
    trash: { files: files.trashFiles, bytes: files.trashBytes },
    external:
      files.movedFiles || config.storage.external.length
        ? { files: files.movedFiles, bytes: files.movedBytes }
        : null,
    database,
  };
};

export const readStorage = async (
  db: Db,
  rights: DatabaseRights
): Promise<Reading> => {
  const use = await readStorageUse(db, rights);
  const reading = emptyReading();
  const { levels } = reading;
  levels['storage.attachments'] = use.attachments.bytes;
  levels['storage.copies'] = use.copyBytes;
  levels['storage.external'] = use.external?.bytes ?? 0;
  levels['database.size'] = use.database.bytes;
  levels['database.indexes'] = use.database.indexBytes;
  if (use.uploading.bytes !== null)
    levels['storage.uploading'] = use.uploading.bytes;
  if (use.database.logBytes !== null)
    levels['database.wal'] = use.database.logBytes;
  return reading;
};

type Mount = { device: string; point: string };

export const parseMounts = (text: string): Mount[] =>
  text.split('\n').flatMap((line) => {
    const [, , device, , point] = line.split(' ');
    if (!device || !point) return [];
    // Spaces and the like are written as octal numbers.
    const plain = point.replace(/\\(\d{3})/g, (_, code: string) =>
      String.fromCharCode(parseInt(code, 8))
    );
    return [{ device, point: plain }];
  });

/** The mount that holds a path. A later one covers an earlier one. */
export const findMount = (mounts: Mount[], file: string) =>
  mounts.reduce<Mount | undefined>((found, mount) => {
    const inside =
      file === mount.point ||
      file.startsWith(mount.point === '/' ? '/' : mount.point + '/');
    return inside && mount.point.length >= (found?.point.length ?? 0)
      ? mount
      : found;
  }, undefined);

const mountFile = '/proc/self/mountinfo';
const bootFile = '/proc/sys/kernel/random/boot_id';

/**
 * PostgreSQL cannot tell how full its disk is. It can tell which disk that is,
 * and the application may see the same one through a mount of its own.
 */
const findDatabaseDisk = async (db: Db, rights: DatabaseRights) => {
  if (!rights.files) return null;
  const [{ rows }, mounts, boot] = await Promise.all([
    sql<{ mounts: string; boot: string; directory: string }>`/* usage */ SELECT
      pg_read_file(${sql.lit(mountFile)}, true) AS "mounts",
      pg_read_file(${sql.lit(bootFile)}, true) AS "boot",
      current_setting('data_directory') AS "directory"
    `.execute(db),
    readText(mountFile),
    readText(bootFile),
  ]);
  const found = rows[0];
  // The same numbers name other disks on another server.
  if (!found?.mounts || !mounts || !boot || found.boot !== boot) return null;
  const { device } =
    findMount(parseMounts(found.mounts), found.directory) ?? {};
  if (!device) return null;
  const own = parseMounts(mounts);
  return { device, point: own.find((row) => row.device === device)?.point };
};

/** The first upload creates the directory, so ask for the one it will be in. */
const readSpace = async (directory: string) => {
  for (let place = directory; ; place = path.dirname(place)) {
    const space = await statfs(place).catch(() => null);
    if (space || place === path.dirname(place)) return space;
  }
};

/** Null for object storage, or when it could not be read. */
export const readAttachmentDisk = async () => {
  const { provider } = config.storage;
  const space =
    provider.type === 'file' &&
    (await readSpace(path.resolve(provider.directory)));
  return space && space.blocks > 0
    ? {
        totalBytes: space.blocks * space.bsize,
        freeBytes: space.bavail * space.bsize,
      }
    : null;
};

/** Free space where the attachments and the database are. */
export const readDisks = async (
  db: Db
): Promise<Pick<UsageOverview, 'disks' | 'unseen'>> => {
  const disks: UsageOverview['disks'] = [];
  const unseen: UsageOverview['unseen'] = [];
  const add = async (
    holds: UsageOverview['unseen'],
    directory: string | undefined
  ) => {
    const space = directory && (await readSpace(directory));
    if (!space || space.blocks <= 0) {
      unseen.push(...holds);
      return;
    }
    const free = space.bavail / space.blocks;
    disks.push({
      holds,
      freeBytes: space.bavail * space.bsize,
      level: checkLevel((1 - free) * 100),
    });
  };

  const database = await readDatabaseRights(db)
    .then((rights) => findDatabaseDisk(db, rights))
    .catch(() => null);
  const { provider } = config.storage;
  if (provider.type !== 'file') {
    await add(['database'], database?.point);
    return { disks, unseen };
  }
  const directory = path.resolve(provider.directory);
  const mount = findMount(
    parseMounts((await readText(mountFile)) ?? ''),
    directory
  );
  if (database && mount?.device === database.device) {
    await add(['attachments', 'database'], directory);
  } else {
    await add(['attachments'], directory);
    await add(['database'], database?.point);
  }
  return { disks, unseen };
};
