import { sql, type Transaction } from 'kysely';

import {
  databaseAheadByteLimit,
  type DatabaseAheadInput,
  type DatabaseAheadNode,
  type DatabaseAheadOutput,
} from '@colanode/core';
import { encodeState, mergeUpdates } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { nodeOutsideConversations } from '@colanode/server/lib/chat-policy';
import { canSyncRoot } from '@colanode/server/lib/groups';
import type { WorkspaceContext } from '@colanode/server/types/api';

const NOTHING: DatabaseAheadOutput = { nodes: [], rowCount: 0, hasMore: false };

export const readDatabaseAhead = async (
  workspace: WorkspaceContext,
  { databaseId, rows }: DatabaseAheadInput
): Promise<DatabaseAheadOutput> =>
  database
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute(async (trx) => {
      // Check the database once, in the same snapshot as the rows. No chat
      // descendants even when conversations are enabled.
      const node = await trx
        .selectFrom('nodes')
        .select('root_id')
        .where('id', '=', databaseId)
        .where('workspace_id', '=', workspace.id)
        .where('type', '=', 'database')
        .where(nodeOutsideConversations(databaseId, workspace.id))
        .executeTakeFirst();
      if (
        !node ||
        !(await canSyncRoot(workspace.id, workspace.user.id, node.root_id, trx))
      )
        return NOTHING;
      let query = trx
        .selectFrom('nodes as n')
        .select('n.id')
        .where('n.workspace_id', '=', workspace.id)
        .where('n.root_id', '=', node.root_id)
        .where('n.parent_id', '=', databaseId)
        .where('n.type', '=', 'record');
      if (rows.nameDirection) {
        const name =
          rows.locale === 'ja'
            ? sql`(n.attributes->>'name') collate "ja-x-icu"`
            : sql`(n.attributes->>'name') collate "und-x-icu"`;
        query = query.orderBy(name, rows.nameDirection);
      }
      const found = await query
        .orderBy(sql`n.id collate "C"`)
        .limit(rows.limit + 1)
        .execute();
      const ids = found.slice(0, rows.limit).map((row) => row.id);
      return {
        nodes: await readNodesAhead(trx, workspace.id, node.root_id, ids),
        rowCount: ids.length,
        hasMore: found.length > rows.limit,
      };
    });

/** Whole nodes, in the order asked for, as far as they fit. */
export const readNodesAhead = async (
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  rootId: string,
  ids: string[],
  byteLimit = databaseAheadByteLimit
): Promise<DatabaseAheadNode[]> => {
  if (ids.length === 0) return [];
  const nodes = await trx
    .selectFrom('nodes as n')
    .leftJoin('documents as d', 'd.id', 'n.id')
    .select([
      'n.id',
      'n.revision',
      'n.created_at',
      'n.created_by',
      'n.updated_at',
      'n.updated_by',
      'd.id as document_id',
    ])
    .where('n.id', 'in', ids)
    .where('n.workspace_id', '=', workspaceId)
    .where('n.root_id', '=', rootId)
    .execute();
  // Bound the input to CRDT merging too. Never merge a partial history:
  // a large page is left to ordinary sync without advancing any cursor.
  const history = trx
    .selectFrom('node_updates')
    .where('node_id', 'in', ids)
    .where('workspace_id', '=', workspaceId)
    .where('root_id', '=', rootId);
  const size = await history
    .select([
      sql<string>`sum(octet_length(data))`.as('bytes'),
      sql<string>`count(*)`.as('updates'),
    ])
    .executeTakeFirstOrThrow();
  if (
    Number(size.bytes) > databaseAheadByteLimit ||
    Number(size.updates) > 4096
  )
    return [];
  const updates = await history
    .select(['node_id', 'data'])
    .orderBy('revision', 'asc')
    .execute();

  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const updatesById = new Map<string, Uint8Array[]>();
  for (const { node_id, data } of updates) {
    const list = updatesById.get(node_id);
    if (list) list.push(data);
    else updatesById.set(node_id, [data]);
  }

  const result: DatabaseAheadNode[] = [];
  let bytes = 0;
  // In the order asked for, so what does not fit is what is furthest down.
  for (const id of ids) {
    const node = nodesById.get(id);
    const data = updatesById.get(id);
    if (!node || !data) continue;
    const state = encodeState(mergeUpdates(data));
    bytes += state.length;
    if (bytes > byteLimit) break;
    result.push({
      id,
      rootId,
      revision: node.revision.toString(),
      state,
      hasDocument: node.document_id !== null,
      createdAt: node.created_at.toISOString(),
      createdBy: node.created_by,
      updatedAt: node.updated_at?.toISOString() ?? null,
      updatedBy: node.updated_by,
    });
  }
  return result;
};
