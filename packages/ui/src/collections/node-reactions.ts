import {
  BasicIndex,
  createCollection,
  parseLoadSubsetOptions,
} from '@tanstack/react-db';

import { NodeReaction } from '@colanode/client/types';
import {
  applyNodeReactionTransaction,
  buildNodeReactionKey,
} from '@colanode/ui/lib/nodes';

const keyOf = (item: NodeReaction) =>
  buildNodeReactionKey(item.nodeId, item.collaboratorId, item.reaction);

export const createNodeReactionsCollection = (userId: string) => {
  return createCollection<NodeReaction, string>({
    syncMode: 'on-demand',
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    getKey: keyOf,
    sync: {
      sync({ begin, write, commit }) {
        // All of this ends with the cleanup, as what the collection holds does.
        // It starts again, and has to read again, when it is next used.
        let stopped = false;
        const held = new Map<string, Map<string, NodeReaction>>();
        const loads = new Map<string, Promise<void>>();
        // What changed while a node was being read. That is newer than the answer.
        const changed = new Map<string, Set<string>>();

        const put = (value: NodeReaction) => {
          const reactions = held.get(value.nodeId) ?? new Map();
          held.set(value.nodeId, reactions);
          const key = keyOf(value);
          write({ type: reactions.has(key) ? 'update' : 'insert', value });
          reactions.set(key, value);
        };
        const remove = (value: NodeReaction) => {
          if (held.get(value.nodeId)?.delete(keyOf(value)))
            write({ type: 'delete', value });
        };

        const read = async (nodeId: string) => {
          const newer = new Set<string>();
          changed.set(nodeId, newer);
          try {
            const reactions = await window.colanode.executeQuery({
              type: 'node.reaction.list',
              userId,
              nodeId,
            });
            if (stopped) return;
            const current = new Set(reactions.map(keyOf));
            begin();
            for (const [key, value] of [...(held.get(nodeId) ?? [])])
              if (!current.has(key) && !newer.has(key)) remove(value);
            for (const value of reactions)
              if (!newer.has(keyOf(value))) put(value);
            commit();
          } finally {
            changed.delete(nodeId);
          }
        };

        const subscriptionId = window.eventBus.subscribe((event) => {
          if (
            (event.type !== 'node.reaction.created' &&
              event.type !== 'node.reaction.deleted') ||
            event.workspace.userId !== userId ||
            !loads.has(event.nodeReaction.nodeId)
          )
            return;

          const value = event.nodeReaction;
          changed.get(value.nodeId)?.add(keyOf(value));
          begin();
          if (event.type === 'node.reaction.created') put(value);
          else remove(value);
          commit();
        });

        return {
          cleanup: () => {
            stopped = true;
            window.eventBus.unsubscribe(subscriptionId);
          },
          loadSubset: (options) => {
            const nodeId = parseLoadSubsetOptions(options).filters.find(
              (filter) => filter.field.join('.') === 'nodeId'
            )?.value;
            if (!nodeId) return true;

            const current = loads.get(nodeId);
            if (current) return current;

            const load = read(nodeId).catch((error) => {
              if (stopped) return;
              // It is read again the next time it is shown.
              loads.delete(nodeId);
              console.error('Could not read the reactions.', error);
            });
            loads.set(nodeId, load);
            return load;
          },
        };
      },
    },
    onInsert: async ({ transaction }) => {
      await applyNodeReactionTransaction(userId, transaction);
    },
    onUpdate: async ({ transaction }) => {
      await applyNodeReactionTransaction(userId, transaction);
    },
    onDelete: async ({ transaction }) => {
      await applyNodeReactionTransaction(userId, transaction);
    },
  });
};
