// Modified: refresh record activity on document update events.
import { BasicIndex, createCollection } from '@tanstack/react-db';

import { withRecordActivity } from '@colanode/client/lib';
import { LocalNode } from '@colanode/client/types';
import { parseNodeSubset } from '@colanode/ui/lib/node-subset';
import { applyNodeTransaction } from '@colanode/ui/lib/nodes';
import type { RenderSpan } from '@colanode/ui/window';

const subsetSpan = (
  filters: ReturnType<typeof parseNodeSubset>['filters']
): RenderSpan => {
  const fields = new Set(filters.map((filter) => filter.field.join('.')));
  if (fields.has('id')) return 'subset-id';
  if (fields.has('parentId')) return 'subset-parent';
  if (fields.has('type')) return 'subset-type';
  return 'subset-other';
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
        // Where the time before the first screen goes: asking, waiting,
        // writing the rows in, and the moment anything reading this
        // collection is allowed to show something.
        const initialStartedAt = performance.now();
        window.colanode?.markRenderStage?.('nodes-initial-start');
        window.colanode
          .executeQuery({
            type: 'node.list',
            userId,
            // What the sidebar shows while nothing is expanded. Everything
            // below a space is asked for when a row is mounted, and the open
            // page's own node by its id, so loading the whole tree here only
            // delayed both. Spaces stay: they are the roots the rest hangs
            // from, and what is in this collection when it opens has to be
            // something that can be said in a sentence.
            filters: [{ field: ['type'], operator: 'eq', value: 'space' }],
            sorts: [],
          })
          .then((nodes) => {
            const respondedAt = performance.now();
            window.colanode?.markRenderStage?.('nodes-initial-response');
            begin();
            for (const node of nodes) {
              upsert(node);
            }
            commit();
            window.colanode?.markRenderStage?.('nodes-initial-commit');
            markReady();
            window.colanode?.markRenderStage?.('nodes-ready');
            window.colanode?.recordRenderSpan?.('nodes-initial', {
              durationMs: respondedAt - initialStartedAt,
              rows: nodes.length,
            });
            window.colanode?.recordRenderSpan?.('nodes-initial-write', {
              durationMs: performance.now() - respondedAt,
              rows: nodes.length,
            });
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
            const startedAt = performance.now();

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
            // Which kind of subset was asked for, how many came back and how
            // long it took. The field names are the shape of the request, not
            // its values.
            window.colanode?.recordRenderSpan?.(
              subsetSpan(parsedOptions.filters),
              { durationMs: performance.now() - startedAt, rows: nodes.length }
            );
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
