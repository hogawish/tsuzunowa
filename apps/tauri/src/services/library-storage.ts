import {
  LibraryError,
  LibraryManifest,
  libraryManifestSchema,
  LibraryPaths,
  LibraryStorage,
} from '@colanode/client/services';
import { TauriFileSystem } from '@colanode/tauri/services/file-system';
import { HostError, Invoke } from '@colanode/tauri/services/host';
import { TauriPathService } from '@colanode/tauri/services/path-service';

const MANIFEST = 'library.json';

export class TauriLibraryStorage implements LibraryStorage {
  constructor(
    private readonly invoke: Invoke,
    private readonly fs: TauriFileSystem,
    private readonly path: TauriPathService
  ) {}

  public get handoffs(): string {
    return this.path.handoffs;
  }

  public replaceFile(path: string, data: Uint8Array): Promise<void> {
    return this.fs.write(path, data, 'replace');
  }

  public async writeOnce(path: string, data: Uint8Array): Promise<void> {
    try {
      await this.fs.write(path, data, 'once');
    } catch (error) {
      if (!(error instanceof HostError) || error.code !== 'already_exists')
        throw error;
    }
  }

  public hash(path: string): Promise<string> {
    return this.invoke('file_hash', { path });
  }

  public join = (...parts: string[]) => this.path.join(...parts);

  public paths(id: string): LibraryPaths {
    const directory = this.join(this.path.libraries, id);
    return {
      directory,
      database: this.join(directory, 'library.db'),
      files: this.join(directory, 'files'),
      backups: this.join(directory, 'backups'),
    };
  }

  public async listManifests(): Promise<LibraryManifest[]> {
    if (!(await this.fs.exists(this.path.libraries))) return [];
    const names = await this.fs.listFiles(this.path.libraries);
    const found = await Promise.all(names.map((id) => this.readManifest(id)));
    return found.filter((manifest) => manifest !== null);
  }

  public async readManifest(id: string): Promise<LibraryManifest | null> {
    try {
      const bytes = await this.fs.readFile(
        this.join(this.paths(id).directory, MANIFEST)
      );
      const manifest = libraryManifestSchema.parse(
        JSON.parse(new TextDecoder().decode(bytes))
      );
      // One that was set aside has another folder name than its own.
      return manifest.id === id ? manifest : null;
    } catch {
      return null;
    }
  }

  public writeManifest(manifest: LibraryManifest): Promise<void> {
    return this.fs.write(
      this.join(this.paths(manifest.id).directory, MANIFEST),
      new TextEncoder().encode(JSON.stringify(manifest)),
      'replace'
    );
  }

  public rename(from: string, to: string): Promise<void> {
    return this.fs.rename(from, to);
  }

  public writeArchive({
    manifest,
    ...archive
  }: Parameters<LibraryStorage['writeArchive']>[0]): Promise<string[]> {
    return this.archive('library_export', { ...archive, library: manifest });
  }

  public writeCopy({
    manifest,
    ...copy
  }: Parameters<LibraryStorage['writeCopy']>[0]): Promise<void> {
    return this.archive('library_copy', { ...copy, library: manifest });
  }

  public deleteCopy(
    copy: Parameters<LibraryStorage['deleteCopy']>[0]
  ): Promise<void> {
    return this.archive('library_copy_delete', copy);
  }

  public async readArchive(
    source: string,
    replace: boolean
  ): Promise<LibraryManifest> {
    return libraryManifestSchema.parse(
      await this.archive('library_restore', { source, replace })
    );
  }

  private async archive<T>(
    command: string,
    args: Record<string, unknown>
  ): Promise<T> {
    try {
      return await this.invoke<T>(command, args);
    } catch (error) {
      const code = error instanceof HostError ? error.code : null;
      // Windows answers in its own words, and in the language of the PC.
      if (command === 'library_copy' && code === 'not_found')
        throw new Error('The folder could not be found.', { cause: error });
      if (command === 'library_copy' && code === 'refused')
        throw new Error('The folder has to be chosen again.', { cause: error });
      if (
        code === 'already_exists' ||
        code === 'damaged' ||
        code === 'invalid_archive' ||
        code === 'no_space' ||
        code === 'too_new'
      )
        throw new LibraryError(code, (error as Error).message, {
          cause: error,
        });
      throw error;
    }
  }
}
