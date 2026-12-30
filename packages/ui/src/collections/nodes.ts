// Modified: refresh record activity on document update events.
import { BasicIndex, createCollection } from '@tanstack/react-db';
import { toast } from 'sonner';

import { withRecordActivity } from '@colanode/client/lib';
import type { Event, LocalNode } from '@colanode/client/types';
import { createEventBatch } from '@colanode/ui/collections/event-batch';
import {
  buildNodeSubsetMatcher,
  parseNodeSubset,
} from '@colanode/ui/lib/node-subset';
import { applyNodeTransaction } from '@colanode/ui/lib/nodes';

// Short waits: the read is local, so a failure is usually a database that
// is busy or briefly unavailable rather than a network away.
const INITIAL_LOAD_RETRIES = [200, 600, 1_500];

// Read when the workspace opens, whatever is on screen.
const INITIAL_TYPES: LocalNode['type'][] = [
  'space',
  'chat',
  'database',
  'channel',
];

type NodeEvent = Extract<
  Event,
  {
    type:
      | 'node.created'
      | 'node.updated'
      | 'node.deleted'
      | 'document.updated'
      | 'record.activity.updated';
  }
>;

const isNodeEvent = (event: Event): event is NodeEvent =>
  event.type === 'node.created' ||
  event.type === 'node.updated' ||
  event.type === 'node.deleted' ||
  event.type === 'document.updated' ||
  event.type === 'record.activity.updated';

const reportInitialLoadFailure = (error: unknown, retry: () => void) => {
  // Said out loud, because the screen is about to stop waiting and an
  // unread workspace would otherwise look like an empty one.
  console.error('Could not read the workspace contents.', error);
  toast.error('Could not read this workspace. Some content may be missing.', {
    action: { label: 'Try again', onClick: retry },
    duration: Infinity,
  });
};

export type NodesCollection = ReturnType<typeof createNodesCollection>;

export const createNodesCollection = (userId: string) => {
  let flushEvents = () => {};
  let holdNodes: (nodes: LocalNode[]) => void = () => {};
  return createCollection<LocalNode, string>({
    getKey(item) {
      return item.id;
    },
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    syncMode: 'on-demand',
    utils: {
      /**
       * Takes in nodes a screen read from the local database by itself. A
       * change to a node can only be made here once the node is.
       */
      hold: (nodes: LocalNode[]) => holdNodes(nodes),
      /** Shows the changes that have arrived without waiting any longer. */
      flush: () => flushEvents(),
    },

    sync: {
      rowUpdateMode: 'full',
      sync({ begin, write, commit, markReady, collection }) {
        // What the queries on screen have asked for, until they let go of it.
        const subsets = new Map<object, (node: LocalNode) => boolean>();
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
                  value: INITIAL_TYPES,
                },
              ],
              sorts: [],
            });

            // The answer may arrive after the collection was torn down, or
            // after a retry already delivered one. Either way it is not
            // written twice.
            if (loaded || abandoned) return;

            batch.flush();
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

        // Every commit costs time in proportion to all the nodes held here, and
        // makes each query on screen look at the change. A workspace arriving
        // for the first time sends more nodes than any screen shows, so only
        // the ones some query asked for are taken in. The rest stay in the
        // local database, where a query that needs them later reads them.
        const isWanted = (node: LocalNode) =>
          collection.has(node.id) ||
          INITIAL_TYPES.includes(node.type) ||
          [...subsets.values()].some((matches) => matches(node));

        const applyEvent = (event: NodeEvent) => {
          if (event.type === 'node.created') {
            removed.delete(event.node.id);
            if (known.has(event.node.id) || isWanted(event.node))
              upsert(event.node);
          } else if (event.type === 'node.updated') {
            if (known.has(event.node.id) || isWanted(event.node))
              write({ type: 'update', value: remember(event.node) });
          } else if (event.type === 'node.deleted') {
            const held = known.delete(event.node.id);
            removed.add(event.node.id);
            if (held || collection.has(event.node.id))
              write({ type: 'delete', value: event.node });
          } else {
            const node = known.get(event.document.id);
            if (node?.type !== 'record') return;
            const value = withRecordActivity(node, event.document);
            known.set(node.id, value);
            write({ type: 'update', value });
          }
        };

        const batch = createEventBatch<NodeEvent>((events) => {
          begin();
          try {
            for (const event of events) {
              // One change that cannot be applied must not take the ones
              // that arrived with it.
              try {
                applyEvent(event);
              } catch (error) {
                console.error('Could not show a change to a node.', error);
              }
            }
          } finally {
            commit();
          }
        });
        flushEvents = batch.flush;
        holdNodes = (nodes) => {
          // What is held already is kept up to date by the changes.
          const missing = nodes.filter((node) => !known.has(node.id));
          if (missing.length === 0) return;
          batch.flush();
          begin();
          for (const node of missing) upsert(node);
          commit();
        };

        const subscriptionId = window.eventBus.subscribe((event) => {
          if (isNodeEvent(event) && event.workspace.userId === userId)
            batch.add(event);
        });

        return {
          cleanup: () => {
            abandoned = true;
            if (retryTimer !== undefined) clearTimeout(retryTimer);
            batch.cancel();
            holdNodes = () => {};
            subsets.clear();
            known.clear();
            removed.clear();
            window.eventBus.unsubscribe(subscriptionId);
          },
          loadSubset: async (options) => {
            const parsedOptions = parseNodeSubset(options);
            if (parsedOptions.empty) return;
            // Before the read, so that nothing arriving during it is missed.
            subsets.set(options, buildNodeSubsetMatcher(parsedOptions.filters));

            const nodes = await window.colanode.executeQuery({
              type: 'node.list',
              userId,
              filters: parsedOptions.filters,
              sorts: parsedOptions.sorts,
              limit: parsedOptions.limit,
            });

            // Changes that arrived before this answer are older than it.
            batch.flush();
            begin();
            for (const node of nodes) {
              upsert(node);
            }
            commit();
          },
          unloadSubset: (options) => {
            subsets.delete(options);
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
