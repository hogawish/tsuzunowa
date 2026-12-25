import { BasicIndex, createCollection } from '@tanstack/react-db';

import { Download } from '@colanode/client/types';
import { initialListSync } from '@colanode/ui/collections/initial-load';

export const createDownloadsCollection = (userId: string) => {
  return createCollection<Download, string>({
    getKey(item) {
      return item.id;
    },
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    sync: {
      sync: initialListSync<Download>({
        subject: 'your downloads',
        critical: false,
        read: () =>
          window.colanode.executeQuery({ type: 'download.list', userId }),
        key: (item) => item.id,
        event: (event) => {
          if (
            (event.type === 'download.created' ||
              event.type === 'download.updated' ||
              event.type === 'download.deleted') &&
            event.workspace.userId === userId
          ) {
            return {
              item: event.download,
              deleted: event.type === 'download.deleted',
            };
          }
        },
      }),
    },
  });
};
