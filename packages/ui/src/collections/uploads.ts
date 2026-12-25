import { BasicIndex, createCollection } from '@tanstack/react-db';

import { Upload } from '@colanode/client/types';
import { initialListSync } from '@colanode/ui/collections/initial-load';

export const createUploadsCollection = (userId: string) => {
  return createCollection<Upload, string>({
    getKey(item) {
      return item.fileId;
    },
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    sync: {
      sync: initialListSync<Upload>({
        subject: 'your uploads',
        critical: false,
        read: () =>
          window.colanode.executeQuery({ type: 'upload.list', userId }),
        key: (item) => item.fileId,
        event: (event) => {
          if (
            (event.type === 'upload.created' ||
              event.type === 'upload.updated' ||
              event.type === 'upload.deleted') &&
            event.workspace.userId === userId
          ) {
            return {
              item: event.upload,
              deleted: event.type === 'upload.deleted',
            };
          }
        },
      }),
    },
  });
};
