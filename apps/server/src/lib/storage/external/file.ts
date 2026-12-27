import { randomUUID } from 'node:crypto';
import { constants, createWriteStream, promises as fs } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { resolveStoragePath } from '@colanode/server/lib/storage/paths';

import {
  type ExternalStorage,
  readSmallText,
  storageError,
  type StoredObject,
} from './core';

const partsKey = 'tsuzunowa-link/parts';

const isMissing = (error: unknown) =>
  (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

/** A directory, such as one that a file server is mounted on. */
export class ExternalFileStorage implements ExternalStorage {
  constructor(private readonly directory: string) {}

  private resolve(key: string) {
    const path = resolveStoragePath(this.directory, key);
    if (!path)
      throw storageError('INVALID_KEY', 'The key is outside the storage.');
    return path;
  }

  async put(
    key: string,
    data: Readable,
    _size: number,
    signal: AbortSignal
  ): Promise<void> {
    const path = this.resolve(key);
    await this.removeParts(key);
    await fs.mkdir(dirname(path), { recursive: true });
    // A reader never sees a part of a file, and two copies that overlap do not
    // write into each other.
    const partial = `${this.resolve(partsKey)}/${basename(key)}.${randomUUID()}`;
    await fs.mkdir(dirname(partial), { recursive: true });
    try {
      await pipeline(data, createWriteStream(partial, { flush: true }), {
        signal,
      });
      await fs.rename(partial, path);
    } catch (error) {
      await fs.rm(partial, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Clears away what a server that was cut off had written so far. */
  private async removeParts(key: string) {
    const directory = this.resolve(partsKey);
    let names: string[] = [];
    try {
      names = await fs.readdir(directory);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    for (const name of names)
      if (name.startsWith(`${basename(key)}.`))
        await fs.rm(`${directory}/${name}`, { force: true });
  }

  async read(key: string, signal?: AbortSignal): Promise<Readable> {
    const file = await fs.open(this.resolve(key));
    return file.createReadStream({ signal });
  }

  async size(key: string): Promise<number | null> {
    try {
      return (await fs.stat(this.resolve(key))).size;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async remove(key: string): Promise<void> {
    await this.removeParts(key);
    await fs.rm(this.resolve(key), { force: true });
  }

  async create(key: string, text: string): Promise<boolean> {
    const path = this.resolve(key);
    // The directory itself is never made here. If it is gone, so is the
    // storage.
    await fs.access(this.directory, constants.W_OK);
    await fs.mkdir(dirname(path), { recursive: true });
    try {
      await fs.writeFile(path, text, { flag: 'wx', flush: true });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  }

  async readText(key: string): Promise<string | null> {
    try {
      return await readSmallText(await this.read(key));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async *list(prefix: string): AsyncIterable<StoredObject> {
    let entries;
    try {
      entries = await fs.opendir(this.resolve(prefix.slice(0, -1)), {
        recursive: true,
      });
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    for await (const entry of entries) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      const key = relative(this.directory, path).split(sep).join('/');
      const size = await this.size(key);
      if (size !== null) yield { key, size };
    }
  }
}
