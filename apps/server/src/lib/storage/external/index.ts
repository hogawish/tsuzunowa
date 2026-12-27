import { config } from '@colanode/server/lib/config';
import type { StorageProviderConfig } from '@colanode/server/lib/config/storage';

import type { ExternalStorage } from './core';
import { ExternalFileStorage } from './file';
import { ExternalS3Storage } from './s3';

const build = (provider: StorageProviderConfig): ExternalStorage | null => {
  switch (provider.type) {
    case 'file':
      return new ExternalFileStorage(provider.directory);
    case 's3':
      return new ExternalS3Storage(provider);
    default:
      // Files can be read from it, but not moved to it.
      return null;
  }
};

/** The storages that files can be moved to, by the name in their row. */
export const externalStorages = new Map<string, ExternalStorage>(
  config.storage.external.flatMap(({ id, provider }) => {
    const storage = build(provider);
    return storage ? [[id, storage] as const] : [];
  })
);
