import { BasicIndex, createCollection } from '@tanstack/react-db';

import { User } from '@colanode/client/types';
import { initialListSync } from '@colanode/ui/collections/initial-load';

export const createUsersCollection = (userId: string) => {
  return createCollection<User, string>({
    getKey(item) {
      return item.id;
    },
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    sync: {
      sync: initialListSync<User>({
        subject: 'the people in this workspace',
        critical: false,
        read: () => window.colanode.executeQuery({ type: 'user.list', userId }),
        key: (item) => item.id,
        event: (event) => {
          if (
            (event.type === 'user.created' ||
              event.type === 'user.updated' ||
              event.type === 'user.deleted') &&
            event.workspace.userId === userId
          ) {
            return { item: event.user, deleted: event.type === 'user.deleted' };
          }
        },
      }),
    },
  });
};
