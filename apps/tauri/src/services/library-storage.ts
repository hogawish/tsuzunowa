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
