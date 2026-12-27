import { stat } from 'node:fs/promises';

import { sql } from 'kysely';

import {
  type ServerStorage,
  type ServerStorageOverview,
  type StorageRule,
  type StorageRulePreview,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { PRIMARY_STORAGE_ID } from '@colanode/server/lib/config/storage';
import { failureName } from '@colanode/server/lib/storage/read-failure';

import { externalStorages } from '.';
import { readStorageChecks, resumeProblem } from './check';
import { assertConnected, readMark } from './link';
import { doUploadsWait } from './room';
import { readDiskRoom } from './service';
import { findRule, readStorageSettings } from './settings';
import { readStorageWriter } from './writer';

const connectionMs = 5000;

/** A file server that hangs must not keep the page from showing. */
const soon = <T>(work: Promise<T>, otherwise: T): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(otherwise), connectionMs);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

const checkConnection = (storageId: string, linkId: string) =>
  soon<ServerStorage['connection']>(
    assertConnected(storageId, linkId).then(
      () => 'ok',
      (error) =>
        failureName(error) === 'STORAGE_NOT_CONNECTED'
          ? 'marker_missing'
          : 'unreachable'
    ),
    'unreachable'
  );

const isOnUploadDisk = async (directory: string) => {
  const { provider } = config.storage;
  if (provider.type !== 'file') return false;
  try {
    const [uploads, other] = await Promise.all([
      stat(provider.directory),
      stat(directory),
    ]);
    return uploads.dev === other.dev;
  } catch {
    return false;
  }
};

const none = { files: 0, bytes: 0 };

type LostRow = {
  storageId: string;
  workspaceId: string;
  workspace: string | null;
  files: number;
  fileIds: string[];
};
type Row = { storageId: string; files: number; bytes: number };

export const readStorageOverview = async (): Promise<ServerStorageOverview> => {
  const [
    settings,
    saved,
    links,
    stored,
    moving,
    problems,
    moved,
    kept,
    room,
    writer,
    checks,
    found,
    lost,
  ] = await Promise.all([
    readStorageSettings(),
    database
      .selectFrom('storage_settings')
      .leftJoin('accounts', 'accounts.id', 'storage_settings.updated_by')
      .select(['storage_settings.updated_at', 'accounts.name'])
      .executeTakeFirstOrThrow(),
    database.selectFrom('storage_links').selectAll().execute(),
    sql<Row>`
        SELECT storage_id AS "storageId", count(*)::float8 AS files,
          sum(size)::float8 AS bytes
        FROM uploads WHERE storage_id <> ${PRIMARY_STORAGE_ID} GROUP BY 1
      `.execute(database),
    sql<Row>`
        SELECT to_storage_id AS "storageId", count(*)::float8 AS files,
          sum(size)::float8 AS bytes
        FROM storage_transfers WHERE status IN ('pending', 'copied') GROUP BY 1
      `.execute(database),
    sql<{ storageId: string; code: string; final: boolean; files: number }>`
        SELECT t.to_storage_id AS "storageId", t.last_error AS code,
          t.status = 'failed' AS final, count(*)::float8 AS files
        FROM storage_transfers t
        WHERE t.last_error IS NOT NULL
          AND (t.status IN ('pending', 'copied') OR (t.status = 'failed'
            AND EXISTS (SELECT 1 FROM uploads u
              WHERE u.file_id = t.file_id AND u.upload_id = t.upload_id)))
        GROUP BY 1, 2, 3 ORDER BY files DESC, code
      `.execute(database),
    sql<{ storageId: string; at: Date }>`
        SELECT to_storage_id AS "storageId", max(finished_at) AS at
        FROM storage_transfers WHERE status = 'done' GROUP BY 1
      `.execute(database),
    // Copies that stay on the server for a while after a move.
    sql<Row>`
        SELECT u.storage_id AS "storageId", count(*)::float8 AS files,
          sum(u.size)::float8 AS bytes
        FROM storage_deletions d
        JOIN uploads u ON u.file_id = d.file_id
          AND u.storage_id <> ${PRIMARY_STORAGE_ID}
        WHERE d.deleted_at IS NULL AND d.storage_id = ${PRIMARY_STORAGE_ID}
        GROUP BY 1
      `.execute(database),
    readDiskRoom(),
    // One that cannot be read proves nothing.
    readStorageWriter().catch(() => null),
    readStorageChecks(),
    sql<{ storageId: string; files: number }>`
        SELECT storage_id AS "storageId", count(*)::float8 AS files
        FROM storage_check_files WHERE kind = 'found' GROUP BY 1
      `.execute(database),
    // Those that were deleted since are nobody's loss.
    sql<LostRow>`
        SELECT c.storage_id AS "storageId", u.workspace_id AS "workspaceId",
          w.name AS workspace, count(*)::float8 AS files,
          (array_agg(c.file_id::text ORDER BY c.file_id))[1:100] AS "fileIds"
        FROM storage_check_files c
        JOIN uploads u ON u.file_id = c.file_id AND u.storage_id = c.storage_id
        LEFT JOIN workspaces w ON w.id = u.workspace_id
        WHERE c.kind = 'lost' GROUP BY 1, 2, 3 ORDER BY files DESC, 2
      `.execute(database),
  ]);

  const configured = config.storage.external;
  const forgotten = [...stored.rows, ...links.map((link) => link.storage_id)]
    .map((entry) => (typeof entry === 'string' ? entry : entry.storageId))
    .filter((id) => !configured.some((storage) => storage.id === id));
  const amount = (rows: Row[], id: string) => {
    const row = rows.find(({ storageId }) => storageId === id);
    return row ? { files: row.files, bytes: row.bytes } : none;
  };
  const storages = await Promise.all(
    [
      ...configured,
      ...[...new Set(forgotten)].map((id) => ({ id, provider: null })),
    ].map(async ({ id, provider }): Promise<ServerStorage> => {
      const link = links.find((link) => link.storage_id === id);
      const movable = externalStorages.has(id);
      const check = checks.find(({ storageId }) => storageId === id);
      const foundFiles =
        found.rows.find(({ storageId }) => storageId === id)?.files ?? 0;
      const confirmed = !!writer && link?.writer === writer;
      return {
        id,
        type: provider?.type ?? null,
        movable,
        registered: !!link,
        taken:
          movable &&
          !link &&
          (await soon(
            readMark(id).then(
              (mark) => mark !== null,
              () => false
            ),
            false
          )),
        confirmed,
        stopReason: link?.stop_reason ?? null,
        connection:
          link && movable ? await checkConnection(id, link.link_id) : null,
        onUploadDisk:
          provider?.type === 'file' &&
          (await soon(isOnUploadDisk(provider.directory), false)),
        check: check
          ? {
              state: check.state,
              task: check.task,
              objects: check.objects,
              startedAt: check.startedAt.toISOString(),
              finishedAt: check.finishedAt?.toISOString() ?? null,
              error: check.error,
              otherServer: check.otherServer,
              foreign: check.foreign,
              report: check.report,
              found: foundFiles,
              lost: lost.rows
                .filter(({ storageId }) => storageId === id)
                .map(({ storageId: _, ...row }) => row),
            }
          : null,
        canResume:
          movable &&
          !!config.storage.transfer.identityDirectory &&
          (!confirmed || !!link?.stop_reason) &&
          resumeProblem(check, foundFiles) === null,
        lastMovedAt:
          moved.rows
            .find(({ storageId }) => storageId === id)
            ?.at.toISOString() ?? null,
        stored: amount(stored.rows, id),
        waiting: amount(moving.rows, id),
        problems: problems.rows
          .filter(({ storageId }) => storageId === id)
          .map(({ code, files, final }) => ({ code, files, final })),
      };
    })
  );

  const usable = new Set(
    storages
      .filter(
        (storage) =>
          storage.connection === 'ok' &&
          storage.confirmed &&
          !storage.stopReason
      )
      .map(({ id }) => id)
  );
  // A file that moves within the disk only frees the room that its copy takes.
  const elsewhere = settings.enabled
    ? moving.rows.filter(
        ({ storageId }) =>
          !storages.some(
            ({ id, onUploadDisk }) => id === storageId && onUploadDisk
          )
      )
    : [];
  const freeable = [...elsewhere, ...kept.rows]
    .filter(({ storageId }) => usable.has(storageId))
    .reduce(
      (sum, row) => ({
        files: sum.files + row.files,
        bytes: sum.bytes + row.bytes,
      }),
      none
    );
  return {
    enabled: settings.enabled,
    rules: settings.rules,
    version: settings.version,
    updatedAt: saved.updated_at?.toISOString() ?? null,
    updatedBy: saved.name,
    storages,
    hasIdentityDirectory: !!config.storage.transfer.identityDirectory,
    disk: room && { ...room, uploadsWait: doUploadsWait(), freeable },
    workspaces: configured.length
      ? (
          await database
            .selectFrom('workspaces')
            .select(['id', 'name', 'kind'])
            .where('status', '=', WorkspaceStatus.Active)
            .orderBy('name')
            .orderBy('id')
            .execute()
        ).map(({ id, name, kind }) => ({
          id,
          name,
          personal: kind === 'personal',
        }))
      : [],
  };
};

const pageSize = 20_000;

/** Tries rules on the attachments there are today. Moves nothing. */
export const previewStorageRules = async (
  rules: StorageRule[]
): Promise<StorageRulePreview> => {
  const fits = rules.map(() => ({ ...none }));
  const unmatched = { ...none };
  for (let after = ''; ; ) {
    const rows = await database
      .selectFrom('uploads')
      .innerJoin('workspaces', 'workspaces.id', 'uploads.workspace_id')
      .select([
        'uploads.file_id',
        'uploads.workspace_id',
        'uploads.mime_type',
        'uploads.size',
        'workspaces.kind',
      ])
      .where('uploads.uploaded_at', 'is not', null)
      .where('uploads.file_id', '>', after)
      .orderBy('uploads.file_id')
      .limit(pageSize)
      .execute();
    for (const row of rows) {
      const index = findRule(rules, row, row.kind === 'personal');
      const sum = fits[index] ?? unmatched;
      sum.files++;
      sum.bytes += Number(row.size);
    }
    if (rows.length < pageSize) return { rules: fits, unmatched };
    after = rows[rows.length - 1]!.file_id;
  }
};
