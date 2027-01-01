import { createHash } from 'node:crypto';

import { sql, type Transaction } from 'kysely';

import {
  ApiErrorCode,
  FileStatus,
  fileAttributesSchema,
  type FileAttributes,
  type FileNode,
  openWorkspaceStatuses,
  generateId,
  IdType,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type {
  CreateUpload,
  DatabaseSchema,
  SelectUpload,
} from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import { effectiveWorkspaceFileSizeLimit } from '@colanode/server/lib/config/workspace';
import { asNode } from '@colanode/server/lib/deleted-node-access';
import {
  lockDeletedFile,
  persistHeldUpdate,
} from '@colanode/server/lib/deleted-node-edits';
import {
  fetchNodeUpdates,
  mapNode,
  persistNodeUpdate,
} from '@colanode/server/lib/nodes';
import { storage } from '@colanode/server/lib/storage';

export const tusError = (
  status_code: number,
  code: ApiErrorCode,
  message: string
) => ({
  status_code,
  body: JSON.stringify({ code, message }),
});

const unavailableUpload = () =>
  tusError(404, ApiErrorCode.FileUploadNotFound, 'This upload is unavailable.');

const alreadyUploaded = () =>
  tusError(
    400,
    ApiErrorCode.FileAlreadyUploaded,
    'This file is already uploaded.'
  );

const invalidLength = () =>
  tusError(
    400,
    ApiErrorCode.FileSizeMismatch,
    'The upload must have the same fixed length as the file.'
  );

export const verifyStoredUploadDigest = async (
  path: string,
  size: number,
  expected: string
) => {
  const { stream } = await storage.download(path);
  const hash = createHash('sha256');
  let received = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    received += bytes.length;
    if (received > size) throw invalidLength();
    hash.update(bytes);
  }
  if (received !== size || hash.digest('hex') !== expected)
    throw tusError(
      400,
      ApiErrorCode.FileSizeMismatch,
      'The uploaded file SHA-256 does not match its declared content.'
    );
};

const matchingUpload = (upload: SelectUpload, expected: CreateUpload) =>
  upload.workspace_id === expected.workspace_id &&
  upload.version_id === expected.version_id &&
  upload.path === expected.path &&
  BigInt(upload.size) === BigInt(expected.size);

const matchingScopedUpload = (upload: SelectUpload, expected: CreateUpload) =>
  matchingUpload(upload, expected) &&
  upload.created_by === expected.created_by &&
  upload.root_id === expected.root_id &&
  upload.mime_type === expected.mime_type;

const fetchStoredUpload = async (path: string) => {
  try {
    return await storage.tusStore.getUpload(path);
  } catch (error) {
    if (isMissingUpload(error)) return null;
    throw error;
  }
};

export const isMissingUpload = (error: unknown) => {
  if (!error || typeof error !== 'object') return false;
  const status =
    'status_code' in error
      ? error.status_code
      : 'statusCode' in error
        ? error.statusCode
        : undefined;
  const code = 'code' in error ? error.code : undefined;
  return (
    status === 404 ||
    status === 410 ||
    code === 404 ||
    code === 'ENOENT' ||
    code === 'NoSuchKey' ||
    code === 'BlobNotFound' ||
    code === 'NotFound'
  );
};

export const reservePersonalUpload = async (
  expected: CreateUpload,
  file: FileNode,
  size: number | undefined,
  workspaceMaxFileSize?: string | null
) => reserveFixedUpload(expected, file, size, workspaceMaxFileSize, true);

// Both normal personal uploads and scoped uploads use the same fixed-length
// reservation and quota rules. A scoped caller additionally binds the owner.
export const reserveFixedUpload = async (
  expected: CreateUpload,
  file: FileNode,
  size: number | undefined,
  workspaceMaxFileSize: string | null | undefined,
  personal: boolean,
  tx?: Transaction<DatabaseSchema>
) => {
  if (
    size === undefined ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size !== file.size
  )
    throw invalidLength();
  const previous = await (tx ?? database)
    .selectFrom('uploads')
    .selectAll()
    .where('file_id', '=', expected.file_id)
    .executeTakeFirst();
  if (previous?.uploaded_at || file.status === FileStatus.Ready)
    throw alreadyUploaded();
  if (previous) {
    if (
      !(tx
        ? matchingScopedUpload(previous, expected)
        : matchingUpload(previous, expected)) ||
      (await fetchStoredUpload(previous.path))
    )
      throw tusError(
        409,
        ApiErrorCode.FileUploadFailed,
        'An upload for this file is already reserved. Resume it, or cancel it before starting another.'
      );
    // Storage creation may have failed after the reservation. Retry the same
    // allocation, leaving its size and identity unchanged.
    return previous;
  }

  const { maxFileSize, maxStorageBytes } = personal
    ? (config.workspace.personal ?? {})
    : {};
  const limit = effectiveWorkspaceFileSizeLimit(
    workspaceMaxFileSize,
    maxFileSize
  );
  if (limit !== undefined && BigInt(size) > BigInt(limit))
    throw tusError(
      413,
      ApiErrorCode.WorkspaceMaxFileSizeExceeded,
      personal
        ? 'This file exceeds the maximum size for this personal workspace.'
        : 'The file size exceeds the maximum allowed size for this workspace.'
    );

  const insert = async (tx: Transaction<DatabaseSchema>) => {
    // Different files in the same Workspace reserve against one balance.
    const workspace = await tx
      .selectFrom('workspaces')
      .select(['status', 'kind'])
      .where('id', '=', expected.workspace_id)
      .forUpdate()
      .executeTakeFirst();
    if (
      !workspace ||
      !openWorkspaceStatuses.includes(workspace.status) ||
      (workspace.kind === 'personal') !== personal
    )
      throw unavailableUpload();

    if (maxStorageBytes !== undefined) {
      const { bytes } = await tx
        .selectFrom('uploads')
        .select(
          sql<string>`coalesce(sum(greatest(size, 0)), 0)::text`.as('bytes')
        )
        .where('workspace_id', '=', expected.workspace_id)
        .executeTakeFirstOrThrow();
      if (BigInt(bytes) + BigInt(size) > BigInt(maxStorageBytes))
        throw tusError(
          413,
          ApiErrorCode.WorkspaceStorageLimitExceeded,
          'This personal workspace does not have enough storage. Delete an attachment or cancel an unfinished upload, then retry.'
        );
    }

    return tx
      .insertInto('uploads')
      .values(expected)
      .returningAll()
      .executeTakeFirstOrThrow();
  };
  return tx ? insert(tx) : database.transaction().execute(insert);
};

export const readPersonalUpload = async (
  expected: CreateUpload,
  tx?: Transaction<DatabaseSchema>
) => {
  const reservation = await (tx ?? database)
    .selectFrom('uploads')
    .selectAll()
    .where('file_id', '=', expected.file_id)
    .executeTakeFirst();
  return reservation &&
    (tx
      ? matchingScopedUpload(reservation, expected)
      : matchingUpload(reservation, expected))
    ? reservation
    : null;
};

// The caller holds the per-file lock and, for a scoped upload, the current
// Agent authorization transaction. Never publish file Ready separately from
// its matching completed storage allocation.
export const finalizeFixedUpload = async (
  tx: Transaction<DatabaseSchema>,
  expected: CreateUpload,
  uploadId: string,
  digest?: string
) => {
  const live = await tx
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', expected.file_id)
    .where('workspace_id', '=', expected.workspace_id)
    .forUpdate()
    .executeTakeFirst();
  // It can have been deleted while it was being sent.
  const held = live
    ? null
    : await lockDeletedFile(tx, expected.workspace_id, expected.file_id);
  const node = live ?? (held && asNode(held));
  if (
    !node ||
    node.created_by !== expected.created_by ||
    node.root_id !== expected.root_id
  )
    return null;
  const file = mapNode(node);
  if (
    file.type !== 'file' ||
    file.status !== FileStatus.Pending ||
    file.version !== expected.version_id ||
    file.mimeType !== expected.mime_type ||
    !Number.isSafeInteger(file.size) ||
    file.size < 0 ||
    BigInt(file.size) !== BigInt(expected.size) ||
    file.uploadSha256 !== digest
  )
    return null;
  const reservation = await readPersonalUpload(expected, tx);
  if (
    !reservation ||
    reservation.upload_id !== uploadId ||
    reservation.uploaded_at
  )
    return null;
  const ydoc = new YDoc(
    (await fetchNodeUpdates(node.id, tx)).map((row) => row.data)
  );
  const attributes = fileAttributesSchema.safeParse(ydoc.getObject());
  if (
    !attributes.success ||
    attributes.data.version !== file.version ||
    attributes.data.status !== FileStatus.Pending ||
    attributes.data.uploadSha256 !== digest
  )
    return null;
  const delta = ydoc.update(fileAttributesSchema, {
    ...attributes.data,
    status: FileStatus.Ready,
  });
  if (!delta) return null;
  await tx
    .updateTable('uploads')
    .set({ uploaded_at: new Date() })
    .where('file_id', '=', node.id)
    .where('upload_id', '=', uploadId)
    .where('uploaded_at', 'is', null)
    .returning('upload_id')
    .executeTakeFirstOrThrow();
  if (held) {
    await persistHeldUpdate(tx, held, ydoc.getObject<FileAttributes>(), {
      id: generateId(IdType.Update),
      data: delta,
      date: new Date(),
      userId: expected.created_by,
    });
    return 'deleted' as const;
  }
  return persistNodeUpdate(
    tx,
    node,
    expected.created_by,
    ydoc.getObject<FileAttributes>(),
    delta
  );
};

export const authorizePersonalUploadChunk = async (
  expected: CreateUpload,
  tx?: Transaction<DatabaseSchema>,
  rejectComplete = false
) => {
  const reservation = await readPersonalUpload(expected, tx);
  if (!reservation) throw unavailableUpload();
  if (reservation.uploaded_at) throw alreadyUploaded();
  const stored = await fetchStoredUpload(reservation.path);
  if (
    !stored ||
    stored.metadata?.uploadId !== reservation.upload_id ||
    stored.size !== Number(reservation.size) ||
    stored.offset > Number(reservation.size)
  ) {
    throw unavailableUpload();
  }
  if (rejectComplete && stored.offset === Number(reservation.size))
    throw tusError(
      409,
      ApiErrorCode.FileUploadFailed,
      'The pending upload must be cancelled and restarted.'
    );
  return reservation;
};
