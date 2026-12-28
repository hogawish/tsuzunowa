import { sha256 } from 'js-sha256';

import type { SiteFolder, SiteHash } from '@colanode/core';

type FolderPicker = (options: {
  id: string;
  mode: 'readwrite';
}) => Promise<FileSystemDirectoryHandle>;

const picker = () =>
  (window as { showDirectoryPicker?: FolderPicker }).showDirectoryPicker;

/** Only some browsers have it, and only over a secure connection. */
export const canPickFolder = () => typeof picker() === 'function';

/** Null when the person closes the window without choosing one. */
export const pickSiteFolder = async (): Promise<SiteFolder | null> => {
  try {
    return openSiteFolder(
      await picker()!.call(window, { id: 'static-site', mode: 'readwrite' })
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError')
      return null;
    throw error;
  }
};

export const createSha256 = (): SiteHash => {
  const hash = sha256.create();
  return { update: (chunk) => void hash.update(chunk), hex: () => hash.hex() };
};

const isMissing = (error: unknown) =>
  error instanceof DOMException && error.name === 'NotFoundError';

export const openSiteFolder = (root: FileSystemDirectoryHandle): SiteFolder => {
  const enter = async (path: string, create = false) => {
    const names = path.split('/');
    const name = names.pop()!;
    let directory = root;
    for (const step of names)
      directory = await directory.getDirectoryHandle(step, { create });
    return { directory, name, names };
  };
  return {
    list: async () => {
      const files = new Map<string, number>();
      const walk = async (
        directory: FileSystemDirectoryHandle,
        prefix: string
      ) => {
        for await (const [name, handle] of (
          directory as unknown as {
            entries: () => AsyncIterable<[string, FileSystemHandle]>;
          }
        ).entries()) {
          if (handle instanceof FileSystemDirectoryHandle)
            await walk(handle, `${prefix}${name}/`);
          else
            files.set(
              prefix + name,
              (await (handle as FileSystemFileHandle).getFile()).size
            );
        }
      };
      await walk(root, '');
      return files;
    },
    read: async (path) => {
      const { directory, name } = await enter(path);
      const file = await (await directory.getFileHandle(name)).getFile();
      return file.stream();
    },
    write: async (path, chunks) => {
      const { directory, name } = await enter(path, true);
      const handle = await directory.getFileHandle(name, { create: true });
      // The file only takes on its new content when this is closed.
      const writable = await handle.createWritable();
      try {
        for await (const chunk of chunks)
          await writable.write(chunk as Uint8Array<ArrayBuffer>);
        await writable.close();
      } catch (error) {
        await writable.abort().catch(() => {});
        throw error;
      }
    },
    remove: async (path) => {
      try {
        const { directory, name, names } = await enter(path);
        await directory.removeEntry(name);
        // Folders that are empty now go as well. Others refuse to.
        for (; names.length; names.pop()) {
          const above = await enter(names.join('/'));
          try {
            await above.directory.removeEntry(above.name);
          } catch {
            break;
          }
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    },
  };
};
