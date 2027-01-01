import { sql, type Transaction } from 'kysely';

import type { NodeState } from '@colanode/core';
import { encodeState, mergeUpdates } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';

/** Looks at nobody's access. That is for the caller to ask afterwards. */
export const readStates = (workspaceId: string, ids: string[]) =>
  // The revision a state is handed out with has to describe that state, so
  // both are read from one snapshot. Read apart, a write landing between them
  // would give the caller a revision it has not been told everything about,
  // and the next update would be skipped on its own revision check.
  database
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute(async (trx) => readStatesInSnapshot(trx, workspaceId, ids));

const readStatesInSnapshot = async (
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  ids: string[]
): Promise<{ rootId: string; state: NodeState }[]> => {
  const revisions = await trx
    .selectFrom('nodes')
    .select(['id', 'root_id', 'revision'])
    .where('id', 'in', ids)
    .where('workspace_id', '=', workspaceId)
    .execute();
  if (revisions.length === 0) return [];

  const updates = await trx
    .selectFrom('node_updates')
    .select(['node_id', 'data'])
    .where(
      'node_id',
      'in',
      revisions.map((node) => node.id)
    )
    // The same check the node update stream applies, so a state cannot be
    // read through this route that the stream would not have sent.
    .where(
      chatPolicyAllowsNode(
        sql.ref('node_updates.node_id'),
        sql.ref('node_updates.workspace_id')
      )
    )
    .where('workspace_id', '=', workspaceId)
    .orderBy('revision', 'asc')
    .execute();

  const updatesByNode = new Map<string, Uint8Array[]>();
  for (const update of updates) {
    const existing = updatesByNode.get(update.node_id);
    if (existing) {
      existing.push(update.data);
    } else {
      updatesByNode.set(update.node_id, [update.data]);
    }
  }

  const states: { rootId: string; state: NodeState }[] = [];
  for (const node of revisions) {
    const nodeUpdates = updatesByNode.get(node.id);
    if (!nodeUpdates || nodeUpdates.length === 0) {
      continue;
    }

    states.push({
      rootId: node.root_id,
      state: {
        id: node.id,
        revision: node.revision,
        state: encodeState(mergeUpdates(nodeUpdates)),
      },
    });
  }

  return states;
};
