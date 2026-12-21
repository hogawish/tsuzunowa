import { BasicIndex, createCollection } from '@tanstack/react-db';

import { TempFile } from '@colanode/client/types';
import { initialListSync } from '@colanode/ui/collections/initial-load';

export const createTempFilesCollection = () => {
  return createCollection<TempFile, string>({
    getKey(item) {
      return item.id;
    },
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    sync: {
      sync: initialListSync<TempFile>({
        subject: 'temporary files',
        critical: false,
        read: () => window.colanode.executeQuery({ type: 'temp.file.list' }),
        key: (item) => item.id,
        event: (event) => {
          if (
            event.type === 'temp.file.created' ||
            event.type === 'temp.file.deleted'
          ) {
            return {
              item: event.tempFile,
              deleted: event.type === 'temp.file.deleted',
            };
          }
        },
      }),
    },
  });
};
