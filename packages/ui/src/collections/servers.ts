import { BasicIndex, createCollection } from '@tanstack/react-db';

import { Server } from '@colanode/client/types';
import { initialListSync } from '@colanode/ui/collections/initial-load';

export const createServersCollection = () => {
  return createCollection<Server, string>({
    getKey(item) {
      return item.domain;
    },
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    sync: {
      sync: initialListSync<Server>({
        subject: 'your servers',
        critical: true,
        read: () => window.colanode.executeQuery({ type: 'server.list' }),
        key: (item) => item.domain,
        event: (event) => {
          if (
            event.type === 'server.created' ||
            event.type === 'server.updated' ||
            event.type === 'server.deleted'
          ) {
            return {
              item: event.server,
              deleted: event.type === 'server.deleted',
            };
          }
        },
      }),
    },
  });
};
