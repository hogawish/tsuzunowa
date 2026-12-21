import { BasicIndex, createCollection } from '@tanstack/react-db';

import { Account } from '@colanode/client/types';
import { initialListSync } from '@colanode/ui/collections/initial-load';

export const createAccountsCollection = () => {
  return createCollection<Account, string>({
    getKey(item) {
      return item.id;
    },
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    sync: {
      sync: initialListSync<Account>({
        subject: 'your accounts',
        critical: true,
        read: () => window.colanode.executeQuery({ type: 'account.list' }),
        key: (item) => item.id,
        event: (event) => {
          if (
            event.type === 'account.created' ||
            event.type === 'account.updated' ||
            event.type === 'account.deleted'
          ) {
            return {
              item: { ...event.account, localAvailable: true },
              deleted: event.type === 'account.deleted',
            };
          }
        },
      }),
    },
  });
};
