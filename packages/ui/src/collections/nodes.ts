// Modified: refresh record activity on document update events.
import { BasicIndex, createCollection } from '@tanstack/react-db';
import { toast } from 'sonner';

import { withRecordActivity } from '@colanode/client/lib';
import { LocalNode } from '@colanode/client/types';
import { parseNodeSubset } from '@colanode/ui/lib/node-subset';
import { applyNodeTransaction } from '@colanode/ui/lib/nodes';

// Short waits: the read is local, so a failure is usually a database that
// is busy or briefly unavailable rather than a network away.
const INITIAL_LOAD_RETRIES = [200, 600, 1_500];

const reportInitialLoadFailure = (error: unknown, retry: () => void) => {
  // Said out loud, because the screen is about to stop waiting and an
  // unread workspace would otherwise look like an empty one.
  console.error('Could not read the workspace contents.', error);
  toast.error('Could not read this workspace. Some content may be missing.', {
    action: { label: 'Try again', onClick: retry },
    duration: Infinity,
  });
};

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
        const prepareUpsert = (node: LocalNode, current?: LocalNode) => {
          if (removed.has(node.id)) return;
          if (
            current &&
            BigInt(node.localRevision) < BigInt(current.localRevision)
          )
            return;
          return withRecordActivity(node, current);
        };
        const upsert = (node: LocalNode) => {
          const current = known.get(node.id);
          const value = prepareUpsert(node, current);
          if (!value) return;
          write({ type: current ? 'update' : 'insert', value });
          known.set(node.id, value);
        };
        const applyInitialNodes = (nodes: LocalNode[]) => {
          // Prepare the whole result before opening a sync transaction. A
          // failed row must not leave the cache ahead of the collection.
          const pending = new Map<string, LocalNode>();
          for (const node of nodes) {
            const current = pending.get(node.id) ?? known.get(node.id);
            const value = prepareUpsert(node, current);
            if (value) pending.set(node.id, value);
          }

          begin();
          try {
            for (const [key, value] of pending) {
              write({ type: known.has(key) ? 'update' : 'insert', value });
              known.set(key, value);
            }
          } finally {
            // The sync API has no abort operation. Finalize any successfully
            // queued writes so a retry can upsert them without duplicating rows.
            commit();
          }
        };
        // Until this finishes, nothing reading this collection shows
        // anything, so a read that fails silently leaves the whole screen
        // waiting for an answer that is not coming. It is retried, and if it
        // still will not come the screen is released -- but then it is said
        // out loud, because an empty workspace and an unread one look the
        // same once the waiting stops.
        let loaded = false;
        let abandoned = false;
        let loading = false;
        let retryTimer: ReturnType<typeof setTimeout> | undefined;

        const loadInitial = async (attempt = 0): Promise<void> => {
          if (loaded || abandoned || loading || retryTimer !== undefined)
            return;

          loading = true;
          try {
            const nodes = await window.colanode.executeQuery({
              type: 'node.list',
              userId,
              filters: [
                {
                  field: ['type'],
                  operator: 'in',
                  value: ['space', 'chat', 'database', 'channel'],
                },
              ],
              sorts: [],
            });

            // The answer may arrive after the collection was torn down, or
            // after a retry already delivered one. Either way it is not
            // written twice.
            if (loaded || abandoned) return;

            applyInitialNodes(nodes);
            markReady();
            loaded = true;
          } catch (error) {
            if (loaded || abandoned) return;

            if (attempt < INITIAL_LOAD_RETRIES.length) {
              retryTimer = setTimeout(
                () => {
                  retryTimer = undefined;
                  void loadInitial(attempt + 1);
                },
                INITIAL_LOAD_RETRIES[attempt]
              );
              return;
            }

            reportInitialLoadFailure(error, () => void loadInitial(0));
            markReady();
          } finally {
            loading = false;
          }
        };

        void loadInitial();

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
            abandoned = true;
            if (retryTimer !== undefined) clearTimeout(retryTimer);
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
