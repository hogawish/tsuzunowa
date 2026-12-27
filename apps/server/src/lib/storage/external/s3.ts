import { PassThrough, Readable } from 'node:stream';

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

import type { S3StorageProviderConfig } from '@colanode/server/lib/config/storage';

import {
  type ExternalStorage,
  readSmallText,
  storageError,
  type StoredObject,
} from './core';

/** The largest object that S3 takes in one request. */
const maxPutBytes = 5 * 1024 ** 3;
const smallRequestMs = 30_000;

const status = (error: unknown) =>
  (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
    ?.httpStatusCode;

// A bucket that is not there also answers 404.
const isMissing = (error: unknown) => {
  const name = (error as Error | null)?.name;
  return name === 'NoSuchKey' || name === 'NotFound';
};

export class ExternalS3Storage implements ExternalStorage {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: S3StorageProviderConfig) {
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
      forcePathStyle: config.forcePathStyle,
      requestHandler: { connectionTimeout: 10_000 },
    });
    this.bucket = config.bucket;
  }

  private at(key: string) {
    return { Bucket: this.bucket, Key: key };
  }

  async put(
    key: string,
    data: Readable,
    size: number,
    signal: AbortSignal
  ): Promise<void> {
    if (size > maxPutBytes)
      throw storageError(
        'FILE_TOO_LARGE',
        'The file is larger than this storage takes in one request.'
      );
    // The client leaves an error of the stream it is given unhandled, which ends
    // the process, and never ends the request. So it gets one that has none.
    const body = new PassThrough();
    const broken = new AbortController();
    data.once('error', (error) => broken.abort(error));
    if (data.errored) throw data.errored;
    try {
      await this.client.send(
        new PutObjectCommand({
          ...this.at(key),
          Body: data.pipe(body),
          ContentLength: size,
          ContentType: 'application/octet-stream',
        }),
        { abortSignal: AbortSignal.any([signal, broken.signal]) }
      );
    } catch (error) {
      body.destroy();
      throw data.errored ?? error;
    }
  }

  async read(key: string, signal?: AbortSignal): Promise<Readable> {
    const { Body } = await this.client.send(
      new GetObjectCommand(this.at(key)),
      { abortSignal: signal }
    );
    if (!(Body instanceof Readable))
      throw storageError('UNEXPECTED_CONTENT', 'The object has no content.');
    return Body;
  }

  async size(key: string): Promise<number | null> {
    try {
      const { ContentLength } = await this.client.send(
        new HeadObjectCommand(this.at(key)),
        { abortSignal: AbortSignal.timeout(smallRequestMs) }
      );
      return ContentLength ?? null;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async remove(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand(this.at(key)), {
      abortSignal: AbortSignal.timeout(smallRequestMs),
    });
  }

  async create(key: string, text: string): Promise<boolean> {
    try {
      await this.client.send(
        new PutObjectCommand({
          ...this.at(key),
          Body: text,
          ContentType: 'application/json',
          IfNoneMatch: '*',
        }),
        { abortSignal: AbortSignal.timeout(smallRequestMs) }
      );
      return true;
    } catch (error) {
      if (status(error) === 412) return false;
      throw error;
    }
  }

  async readText(key: string): Promise<string | null> {
    try {
      const signal = AbortSignal.timeout(smallRequestMs);
      return await readSmallText(await this.read(key, signal));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async *list(prefix: string): AsyncIterable<StoredObject> {
    for (let next: string | undefined; ; ) {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: next,
        }),
        { abortSignal: AbortSignal.timeout(smallRequestMs) }
      );
      for (const { Key, Size } of page.Contents ?? [])
        if (Key !== undefined) yield { key: Key, size: Size ?? 0 };
      next = page.NextContinuationToken;
      if (!page.IsTruncated || !next) return;
    }
  }
}
