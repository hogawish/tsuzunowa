import type { Readable } from 'node:stream';

/**
 * A storage that this server moves finished uploads to. Uploads are never
 * received by it, and people never get an address inside it.
 */
export interface ExternalStorage {
  /** Stores the object whole or not at all, replacing one with the same key. */
  put(
    key: string,
    data: Readable,
    size: number,
    signal: AbortSignal
  ): Promise<void>;
  read(key: string, signal?: AbortSignal): Promise<Readable>;
  /** The stored size, or null when there is no such object. */
  size(key: string): Promise<number | null>;
  /** Succeeds when the object is not there. */
  remove(key: string): Promise<void>;
  /** Writes a small text only if the key is free. False when it is taken. */
  create(key: string, text: string): Promise<boolean>;
  readText(key: string): Promise<string | null>;
  /**
   * Every object under a prefix that ends with a slash. Only for when an
   * administrator has the storage checked.
   */
  list(prefix: string): AsyncIterable<StoredObject>;
}

export type StoredObject = { key: string; size: number };

/** Names the server that a storage belongs to. Never changes. */
export const linkMarkerKey = 'tsuzunowa-link/server.json';

/** An error whose code can be shown to an administrator and written to logs. */
export const storageError = (code: string, message: string) =>
  Object.assign(new Error(message), { code });

const smallObjectBytes = 4096;

export const readSmallText = async (stream: Readable): Promise<string> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > smallObjectBytes)
      throw storageError('UNEXPECTED_CONTENT', 'The object is too large.');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
};
