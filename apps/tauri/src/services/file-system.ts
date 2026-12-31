import { FileReadStream, FileSystem } from '@colanode/client/services';
import { encodeBytes, fileUrl, Invoke } from '@colanode/tauri/services/host';

export type WriteMode = 'new' | 'append' | 'replace' | 'once';

export class TauriFileSystem implements FileSystem {
  constructor(private readonly invoke: Invoke) {}

  public makeDirectory(path: string): Promise<void> {
    return this.invoke('file_make_folder', { path });
  }

  public exists(path: string): Promise<boolean> {
    return this.invoke('file_exists', { path });
  }

  public size(path: string): Promise<number> {
    return this.invoke('file_size', { path });
  }

  public delete(path: string): Promise<void> {
    return this.invoke('file_delete', { path });
  }

  public copy(from: string, to: string): Promise<void> {
    return this.invoke('file_copy', { from, to });
  }

  public rename(from: string, to: string): Promise<void> {
    return this.invoke('file_rename', { from, to });
  }

  public listFiles(path: string): Promise<string[]> {
    return this.invoke('file_list', { path });
  }

  public async readFile(path: string): Promise<Uint8Array> {
    return new Uint8Array(
      await this.invoke<ArrayBuffer>('file_read', { path })
    );
  }

  public async readStream(path: string): Promise<FileReadStream> {
    const bytes = await this.invoke<ArrayBuffer>('file_read', { path });
    return new File([bytes], path.split(/[\\/]/).pop()!);
  }

  public writeFile(path: string, data: Uint8Array): Promise<void> {
    return this.write(path, data, 'new');
  }

  public async writeStream(path: string): Promise<WritableStream<Uint8Array>> {
    await this.write(path, new Uint8Array(), 'new');
    return new WritableStream({
      write: (chunk) => this.write(path, chunk, 'append'),
      abort: () => this.delete(path),
    });
  }

  public async url(path: string): Promise<string | null> {
    return (await this.exists(path)) ? fileUrl(path) : null;
  }

  public write(path: string, data: Uint8Array, mode: WriteMode): Promise<void> {
    return this.invoke('file_write', data, {
      'x-path': encodeBytes(new TextEncoder().encode(path)),
      'x-mode': mode,
    });
  }
}
