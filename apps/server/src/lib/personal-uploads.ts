import { sql } from 'kysely';

import {
  ApiErrorCode,
  FileStatus,
  WorkspaceStatus,
  type FileNode,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { CreateUpload, SelectUpload } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import { effectiveWorkspaceFileSizeLimit } from '@colanode/server/lib/config/workspace';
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

const matchingUpload = (upload: SelectUpload, expected: CreateUpload) =>
  upload.workspace_id === expected.workspace_id &&
  upload.version_id === expected.version_id &&
  upload.path === expected.path &&
  BigInt(upload.size) === BigInt(expected.size);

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
) => {
  if (
    size === undefined ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size !== file.size
  )
    throw invalidLength();
  const previous = await database
    .selectFrom('uploads')
    .selectAll()
    .where('file_id', '=', expected.file_id)
    .executeTakeFirst();
  if (previous?.uploaded_at || file.status === FileStatus.Ready)
    throw alreadyUploaded();
  if (previous) {
    if (
      !matchingUpload(previous, expected) ||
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

  const { maxFileSize, maxStorageBytes } = config.workspace.personal ?? {};
  const limit = effectiveWorkspaceFileSizeLimit(
    workspaceMaxFileSize,
    maxFileSize
  );
  if (limit !== undefined && BigInt(size) > BigInt(limit))
    throw tusError(
      413,
      ApiErrorCode.WorkspaceMaxFileSizeExceeded,
      'This file exceeds the maximum size for this personal workspace.'
    );

  return database.transaction().execute(async (tx) => {
    // Different files in the same Workspace reserve against one balance.
    const workspace = await tx
      .selectFrom('workspaces')
      .select(['status', 'kind'])
      .where('id', '=', expected.workspace_id)
      .forUpdate()
      .executeTakeFirst();
    if (
      workspace?.status !== WorkspaceStatus.Active ||
      workspace.kind !== 'personal'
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
  });
};

export const readPersonalUpload = async (expected: CreateUpload) => {
  const reservation = await database
    .selectFrom('uploads')
    .selectAll()
    .where('file_id', '=', expected.file_id)
    .executeTakeFirst();
  return reservation && matchingUpload(reservation, expected)
    ? reservation
    : null;
};

export const authorizePersonalUploadChunk = async (expected: CreateUpload) => {
  const reservation = await readPersonalUpload(expected);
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
  return reservation;
};
