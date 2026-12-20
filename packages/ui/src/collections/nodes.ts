// Modified: refresh record activity on document update events.
import { BasicIndex, createCollection } from '@tanstack/react-db';

import { withRecordActivity } from '@colanode/client/lib';
import { LocalNode } from '@colanode/client/types';
import { parseNodeSubset } from '@colanode/ui/lib/node-subset';
import { applyNodeTransaction } from '@colanode/ui/lib/nodes';

export const createNodesCollection = (userId: string) => {
  return createCollection<LocalNode, string>({
    getKey(item) {
      return item.id;
    },
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    syncMode: 'on-demand',

    sync: {
      rowUpdateMode: 'full',
      sync({ begin, write, commit, markReady }) {
        const known = new Map<string, LocalNode>();
        const removed = new Set<string>();
        const remember = (node: LocalNode) => {
          const value = withRecordActivity(node, known.get(node.id));
          known.set(node.id, value);
          return value;
        };
        const upsert = (node: LocalNode) => {
          if (removed.has(node.id)) return;
          const current = known.get(node.id);
          if (
            current &&
            BigInt(node.localRevision) < BigInt(current.localRevision)
          )
            return;
          const exists = known.has(node.id);
          write({ type: exists ? 'update' : 'insert', value: remember(node) });
        };
        // SQLite will not reach for an index to satisfy IN over the type
        // column, so it walked every node to find the few that root the
        // sidebar. Asking for one type at a time lets each lookup seek.
        Promise.all(
          (['space', 'chat', 'database', 'channel'] as const).map((type) =>
            window.colanode.executeQuery({
              type: 'node.list',
              userId,
              filters: [{ field: ['type'], operator: 'eq', value: type }],
              sorts: [],
            })
          )
        ).then((results) => {
          begin();
          for (const nodes of results) {
            for (const node of nodes) {
              upsert(node);
            }
          }
          commit();
          markReady();
        });

        const subscriptionId = window.eventBus.subscribe((event) => {
          if (
            event.type === 'node.created' &&
            event.workspace.userId === userId
          ) {
            removed.delete(event.node.id);
            begin();
            upsert(event.node);
            commit();
          } else if (
            event.type === 'node.updated' &&
            event.workspace.userId === userId
          ) {
            begin();
            write({ type: 'update', value: remember(event.node) });
            commit();
          } else if (
            (event.type === 'document.updated' ||
              event.type === 'record.activity.updated') &&
            event.workspace.userId === userId
          ) {
            const node = known.get(event.document.id);
            if (node?.type === 'record') {
              const value = withRecordActivity(node, event.document);
              known.set(node.id, value);
              begin();
              write({ type: 'update', value });
              commit();
            }
          } else if (
            event.type === 'node.deleted' &&
            event.workspace.userId === userId
          ) {
            known.delete(event.node.id);
            removed.add(event.node.id);
            begin();
            write({ type: 'delete', value: event.node });
            commit();
          }
        });

        return {
          cleanup: () => {
            known.clear();
            removed.clear();
            window.eventBus.unsubscribe(subscriptionId);
          },
          loadSubset: async (options) => {
            const parsedOptions = parseNodeSubset(options);

            const nodes = await window.colanode.executeQuery({
              type: 'node.list',
              userId,
              filters: parsedOptions.filters,
              sorts: parsedOptions.sorts,
              limit: parsedOptions.limit,
            });

            begin();
            for (const node of nodes) {
              upsert(node);
            }
            commit();
          },
        };
      },
    },
    onInsert: async ({ transaction }) => {
      await applyNodeTransaction(userId, transaction);
    },
    onUpdate: async ({ transaction }) => {
      await applyNodeTransaction(userId, transaction);
    },
    onDelete: async ({ transaction }) => {
      await applyNodeTransaction(userId, transaction);
    },
  });
};
