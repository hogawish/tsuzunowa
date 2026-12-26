import { createWriteStream, promises as fs } from 'fs';
import { dirname } from 'path';
import { Readable } from 'stream';

import { DataStore } from '@tus/server';

import { redis } from '@colanode/server/data/redis';
import type {
  FileStorageProviderConfig,
  TusConfig,
} from '@colanode/server/lib/config/storage';
import { resolveStoragePath } from '@colanode/server/lib/storage/paths';
import { ContainedFileStore } from '@colanode/server/lib/storage/tus/contained-file-store';
import { RedisKvStore } from '@colanode/server/lib/storage/tus/redis-kv';

import type { Storage } from './core';

export class FileSystemStorage implements Storage {
  private readonly directory: string;
  private readonly store: DataStore;

  constructor(config: FileStorageProviderConfig, tusConfig: TusConfig) {
    this.directory = config.directory;
    this.store = new ContainedFileStore({
      directory: this.directory,
      configstore:
        tusConfig.cache.type === 'redis'
          ? new RedisKvStore(redis, tusConfig.cache.prefix)
          : undefined,
    });
  }

  public get tusStore(): DataStore {
    return this.store;
  }

  // Nothing is stored outside the directory, so such a path is reported the
  // same way as a file that is not there.
  private resolve(path: string): string {
    const fullPath = resolveStoragePath(this.directory, path);
    if (!fullPath)
      throw Object.assign(new Error('The stored file does not exist.'), {
        code: 'ENOENT',
      });
    return fullPath;
  }

  async download(
    path: string
  ): Promise<{ stream: Readable; contentType?: string }> {
    const fullPath = this.resolve(path);
    // Opened first, so a file that cannot be read fails here and not after the
    // response has begun.
    const file = await fs.open(fullPath);

    return {
      stream: file.createReadStream(),
      contentType: undefined,
    };
  }

  async delete(path: string): Promise<void> {
    const fullPath = this.resolve(path);
    await fs.unlink(fullPath);
  }

  async upload(
    path: string,
    data: Buffer | Readable,
    _contentType: string,
    _contentLength?: bigint
  ): Promise<void> {
    const fullPath = this.resolve(path);
    await fs.mkdir(dirname(fullPath), { recursive: true });

    if (data instanceof Buffer) {
      await fs.writeFile(fullPath, data);
      return;
    }

    const writeStream = createWriteStream(fullPath);
    await new Promise<void>((resolve, reject) => {
      (data as Readable).pipe(writeStream);
      writeStream.on('finish', resolve);
      writeStream.on('error', reject);
    });
  }
}
