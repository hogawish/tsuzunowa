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
  /** The folders lie outside what signing out or a reset removes. */
  paths(id: string): LibraryPaths;
  join(...parts: string[]): string;
  /** Leaves out folders whose manifest is missing or cannot be read. */
  listManifests(): Promise<LibraryManifest[]>;
  readManifest(id: string): Promise<LibraryManifest | null>;
  /** Replaces the manifest in one step, so a crash leaves the old or the new. */
  writeManifest(manifest: LibraryManifest): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}
