import { config } from '@colanode/server/lib/config';
import {
  PRIMARY_STORAGE_ID,
  type StorageProviderConfig,
  type TusConfig,
} from '@colanode/server/lib/config/storage';

import { AzureBlobStorage } from './azure';
import type { Storage } from './core';
import { FileSystemStorage } from './fs';
import { GCSStorage } from './gcs';
import { S3Storage } from './s3';

const buildStorage = (
  provider: StorageProviderConfig,
  tus: TusConfig
): Storage => {
  switch (provider.type) {
    case 'file':
      return new FileSystemStorage(provider, tus);
    case 's3':
      return new S3Storage(provider, tus);
    case 'gcs':
      return new GCSStorage(provider);
    case 'azure':
      return new AzureBlobStorage(provider, tus);
    default:
      throw new Error(
        `Unsupported storage provider: ${JSON.stringify(provider)}`
      );
  }
};

/** Receives every upload, and keeps the files that no other storage holds. */
export const storage = buildStorage(
  config.storage.provider,
  config.storage.tus
);

/** The storages that uploaded files can be read from, by the name in their row. */
export const fileStorages = new Map<string, Pick<Storage, 'download'>>([
  [PRIMARY_STORAGE_ID, storage],
  ...config.storage.external.map(
    ({ id, provider }) =>
      [id, buildStorage(provider, config.storage.tus)] as const
  ),
]);

export { PRIMARY_STORAGE_ID };
export type { Storage } from './core';
