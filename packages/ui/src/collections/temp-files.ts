import { BasicIndex, createCollection } from '@tanstack/react-db';

import { TempFile } from '@colanode/client/types';
import { startInitialLoad } from '@colanode/ui/collections/initial-load';

export const createTempFilesCollection = () => {
  return createCollection<TempFile, string>({
    getKey(item) {
      return item.id;
    },
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    sync: {
      sync({ begin, write, commit, markReady }) {
        const load = startInitialLoad({
          subject: 'temporary files',
          read: () => window.colanode.executeQuery({ type: 'temp.file.list' }),
          apply: (tempFiles) => {
            begin();

            for (const tempFile of tempFiles) {
              write({ type: 'insert', value: tempFile });
            }

            commit();
          },
          markReady,
        });

        const subscriptionId = window.eventBus.subscribe((event) => {
          if (event.type === 'temp.file.created') {
            begin();
            write({ type: 'insert', value: event.tempFile });
            commit();
          } else if (event.type === 'temp.file.deleted') {
            begin();
            write({ type: 'delete', value: event.tempFile });
            commit();
          }
        });

        return {
          cleanup: () => {
            load.cancel();
            window.eventBus.unsubscribe(subscriptionId);
          },
        };
      },
    },
  });
};
