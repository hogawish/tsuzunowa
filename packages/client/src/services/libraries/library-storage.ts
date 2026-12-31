import { LibraryManifest } from '@colanode/client/services/libraries/library-types';

export type LibraryPaths = {
  directory: string;
  database: string;
  files: string;
  backups: string;
};

/**
 * The part of a library that depends on the app it runs in. It is kept small:
 * where the folders are, and the few file operations that must either happen
 * as a whole or not at all.
 */
export interface LibraryStorage {
  /** Where pages wait for the app that opens a server. */
  handoffs: string;
  /** The folders lie outside what signing out or a reset removes. */
  paths(id: string): LibraryPaths;
  join(...parts: string[]): string;
  /**
   * Leaves out folders whose manifest is missing or cannot be read, and those
   * that were set aside, whose name is no longer the id in the manifest.
   */
  listManifests(): Promise<LibraryManifest[]>;
  readManifest(id: string): Promise<LibraryManifest | null>;
  /** Replaces the manifest in one step, so a crash leaves the old or the new. */
  writeManifest(manifest: LibraryManifest): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Replaces a file in one step. */
  replaceFile(path: string, data: Uint8Array): Promise<void>;
  /** Writes a file in one step, unless there is one. Then that one stays. */
  writeOnce(path: string, data: Uint8Array): Promise<void>;
  /** The SHA-256 of a file, once all of it is on the disk. */
  hash(path: string): Promise<string>;
  /**
   * Writes a whole library to one file outside its folder, reads it back, and
   * returns the names of the attachments it holds. A file that was there
   * before stays until the new one is known to be good.
   */
  writeArchive(archive: {
    database: string;
    files: string;
    manifest: LibraryManifest;
    target: string;
  }): Promise<string[]>;
  /** Writes the same kind of file under a new name into a folder for copies. */
  writeCopy(copy: {
    database: string;
    files: string;
    manifest: LibraryManifest;
    folder: string;
    name: string;
  }): Promise<void>;
  /** Removes such a file, or what is left of it. Never one of anything else. */
  deleteCopy(copy: { folder: string; name: string; id: string }): Promise<void>;
  /**
   * Puts such a file back as a library. One that is already here is refused,
   * or set aside when it is to be replaced; it is never removed.
   */
  readArchive(source: string, replace: boolean): Promise<LibraryManifest>;
}
