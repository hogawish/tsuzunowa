import type { Kysely } from 'kysely';

import {
  extractNodeRole,
  hasNodeRole,
  type FileReadPurpose,
  type Node,
  type NodeRole,
  type SpaceDownloads,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type {
  DatabaseSchema,
  SelectUpload,
} from '@colanode/server/data/schema';
import { readPageAccess } from '@colanode/server/lib/page-access';
import { getSharedPageRole } from '@colanode/server/lib/page-shares';
import { FileDownloadNotAllowedError } from '@colanode/server/lib/storage/read-failure';
import {
  grantFileAccess,
  type FileAccess,
} from '@colanode/server/lib/storage/stored-files';

/** The person a file is read for, as the request was authenticated. */
export type FileReader = {
  id: string;
  groupRoles?: Record<string, NodeRole>;
};

/** `agent` and `notion` are never taken from a request. */
export type FileUse = FileReadPurpose | 'agent' | 'notion';

type FileDownload = {
  /** The file and everything above it, as its access was checked. */
  tree: Node[];
  upload: Pick<SelectUpload, 'mime_type'> & { created_by: string | null };
  reader: FileReader;
};

export const readSpaceDownloads = async (
  spaceId: string,
  db: Kysely<DatabaseSchema> = database
): Promise<SpaceDownloads> => {
  const limit = await db
    .selectFrom('space_download_limits')
    .select('downloads')
    .where('space_id', '=', spaceId)
    .executeTakeFirst();
  return limit?.downloads ?? 'everyone';
};

/** The one rule for which role may download in a space. */
export const allowsDownload = (
  downloads: SpaceDownloads,
  role: NodeRole | null
) => {
  switch (downloads) {
    case 'everyone':
      return true;
    case 'editors':
      return role !== null && hasNodeRole(role, 'editor');
    case 'admins':
      return role === 'admin';
  }
};

/**
 * What a share gives for the attachments of a page, and for those of the rows
 * in its databases, which a share on the page itself opens as well.
 */
const readShareRole = async (
  parents: Node[],
  reader: FileReader
): Promise<NodeRole | null> => {
  const [page, database, last] = parents.slice(-3);
  if (parents.at(-1)?.type === 'page') {
    const { groupRoles, id } = reader;
    return (await readPageAccess(parents, id, groupRoles)).shareRole;
  }
  return page?.type === 'page' &&
    database?.type === 'database' &&
    last?.type === 'record' &&
    last.databaseId === database.id
    ? getSharedPageRole(parents.slice(0, -2), reader.id)
    : null;
};

/**
 * Whether somebody who can see this file may also download it.
 *
 * Only call this once it is known that they can see it.
 */
export const canDownloadFile = async (
  {
    tree,
    upload,
    reader,
  }: Omit<FileDownload, 'upload'> & {
    upload: Pick<FileDownload['upload'], 'created_by'>;
  },
  readLimit: (spaceId: string) => Promise<SpaceDownloads> = readSpaceDownloads
): Promise<boolean> => {
  const downloads = await readLimit(tree[0]!.id);
  if (downloads === 'everyone') return true;
  // Whoever attached it had the file already.
  if (upload.created_by === reader.id) return true;
  const role = extractNodeRole(tree, reader.id, reader.groupRoles);
  if (allowsDownload(downloads, role)) return true;
  // "Can edit" on a page counts like an editor of the space, and never more.
  if (!allowsDownload(downloads, 'editor')) return false;
  const parents = tree.filter(({ type }) => type !== 'file');
  return allowsDownload(downloads, await readShareRole(parents, reader));
};

// Viewing needs the bytes, so these two still get what the app can show. The
// purpose is what the app says it is: this keeps a picture visible, and does
// not keep it from being saved.
const viewingPurposes: readonly FileUse[] = ['view', 'copy-in-space'];

/** Checks the limit of the space before a file is read from its storage. */
export const authorizeFileRead = async (
  file: FileDownload,
  use: FileUse
): Promise<FileAccess> => {
  if (await canDownloadFile(file)) return grantFileAccess('any');
  if (!viewingPurposes.includes(use)) throw new FileDownloadNotAllowedError();
  return grantFileAccess({ viewableAs: file.upload.mime_type });
};
