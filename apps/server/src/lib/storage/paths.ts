import { resolve, sep } from 'node:path';

type FileStorageParts = {
  workspaceId: string;
  fileId: string;
  version: string;
  extension: string;
};

// eslint-disable-next-line no-control-regex -- reject control characters in storage paths.
const invalidPart = /[/\\\u0000-\u001f]/;

/**
 * The storage path of a file node, or null when one of its parts would do more
 * than name the file. Everything else a file name can hold is kept as it is:
 * an extension may be empty, upper case, or in any script.
 */
export const buildFileStoragePath = ({
  workspaceId,
  fileId,
  version,
  extension,
}: FileStorageParts): string | null =>
  [workspaceId, fileId, version, extension].some((part) =>
    invalidPart.test(part)
  )
    ? null
    : `files/${workspaceId}/${fileId}_${version}${extension}`;

/**
 * Resolves a storage path under the storage directory, or returns null when it
 * does not name something inside it. Each segment has to name an entry, so a
 * path cannot step from one folder of the storage to another either.
 */
export const resolveStoragePath = (
  directory: string,
  path: string
): string | null => {
  if (
    path.includes('\0') ||
    path.split('/').some((part) => part === '' || part === '.' || part === '..')
  )
    return null;

  const root = resolve(directory);
  const fullPath = resolve(root, path);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return fullPath.startsWith(prefix) ? fullPath : null;
};
