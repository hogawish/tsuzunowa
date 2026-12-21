import { BasicIndex, createCollection } from '@tanstack/react-db';

import { Workspace } from '@colanode/client/types';

export const createWorkspacesCollection = () => {
  return createCollection<Workspace, string>({
    getKey(item) {
      return item.userId;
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
        const pending = new Map<string, Workspace | undefined>();
        const subscriptionId = window.eventBus.subscribe((event) => {
          if (
            event.type !== 'workspace.created' &&
            event.type !== 'workspace.updated' &&
            event.type !== 'workspace.deleted'
          )
            return;
          const item = { ...event.workspace, localAvailable: true };
          const key = item.userId;
          const deleted = event.type === 'workspace.deleted';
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

        window.colanode
          .executeQuery({ type: 'workspace.list' })
          .then((items) => {
            if (!active) return;
            const current = new Map(items.map((item) => [item.userId, item]));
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
