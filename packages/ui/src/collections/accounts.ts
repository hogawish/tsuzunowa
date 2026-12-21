import { BasicIndex, createCollection } from '@tanstack/react-db';

import { Account } from '@colanode/client/types';

export const createAccountsCollection = () => {
  return createCollection<Account, string>({
    getKey(item) {
      return item.id;
    },
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    sync: {
      sync({ begin, write, commit, markReady, collection }) {
        // Recovery can emit an update for an item whose original creation
        // event was never published. Also preserve events that arrive while
        // the initial query is in flight.
        let ready = false;
        let active = true;
        const pending = new Map<string, Account | undefined>();
        const subscriptionId = window.eventBus.subscribe((event) => {
          if (
            event.type !== 'account.created' &&
            event.type !== 'account.updated' &&
            event.type !== 'account.deleted'
          )
            return;
          const item = { ...event.account, localAvailable: true };
          const key = item.id;
          const deleted = event.type === 'account.deleted';
          if (!ready) {
            pending.set(key, deleted ? undefined : item);
            return;
          }
          const existing = collection.get(key);
          if (deleted && !existing) return;
          begin();
          write({
            type: deleted ? 'delete' : existing ? 'update' : 'insert',
            value: item,
          });
          commit();
        });

        window.colanode.executeQuery({ type: 'account.list' }).then((items) => {
          if (!active) return;
          const current = new Map(items.map((item) => [item.id, item]));
          for (const [key, item] of pending) {
            if (item) current.set(key, item);
            else current.delete(key);
          }
          pending.clear();
          begin();
          for (const item of current.values()) {
            write({ type: 'insert', value: item });
          }
          commit();
          ready = true;
          markReady();
        });

        return {
          cleanup: () => {
            active = false;
            window.eventBus.unsubscribe(subscriptionId);
          },
        };
      },
    },
  });
};
