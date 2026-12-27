import { sql, type Transaction } from 'kysely';

import {
  databaseAheadByteLimit,
  nodeAheadHeldLimit,
  type DatabaseAheadNode,
  type DocumentContent,
  type NodeAheadInput,
  type NodeAheadOutput,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { nodeOutsideConversations } from '@colanode/server/lib/chat-policy';
import { readNodesAhead } from '@colanode/server/lib/database-ahead';
import { canSyncRoot } from '@colanode/server/lib/groups';
import type { WorkspaceContext } from '@colanode/server/types/api';

const NOTHING: NodeAheadOutput = { nodes: [] };
const maxDepth = 128;
const maxDatabases = 50;
const nodesPerRead = 50;

/**
 * What a device needs to open one page before regular sync reaches it. No
 * sync position is involved: the stream passes these nodes again later.
 */
export const readNodeAhead = async (
  workspace: WorkspaceContext,
  { nodeId }: NodeAheadInput
): Promise<NodeAheadOutput> =>
  database
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute(async (trx) => {
      const opened = await trx
        .selectFrom('nodes')
        .select(['root_id', 'type'])
        .where('id', '=', nodeId)
        .where('workspace_id', '=', workspace.id)
        .where(nodeOutsideConversations(nodeId, workspace.id))
        .executeTakeFirst();
      if (
        !opened ||
        !(await canSyncRoot(
          workspace.id,
          workspace.user.id,
          opened.root_id,
          trx
        ))
      )
        return NOTHING;

      const scope = { workspaceId: workspace.id, rootId: opened.root_id };
      const path = await readPath(trx, scope, nodeId);
      const shown = await readShown(trx, scope, nodeId, opened.type);

      const nodes: DatabaseAheadNode[] = [];
      let bytes = databaseAheadByteLimit;
      // The page and what is above it first: without them nothing opens. A
      // long history in one part must not leave the others out.
      for (const part of [path, shown.databases, shown.views, shown.others]) {
        const ids = part.filter((id) => !nodes.some((node) => node.id === id));
        for (let index = 0; index < ids.length; index += nodesPerRead) {
          const read = await readNodesAhead(
            trx,
            workspace.id,
            opened.root_id,
            ids.slice(index, index + nodesPerRead),
            bytes
          );
          nodes.push(...read);
          bytes -= read.reduce((sum, node) => sum + node.state.length, 0);
        }
      }
      return { nodes };
    });

type Scope = { workspaceId: string; rootId: string };

/** The node and everything above it, from the top down. */
const readPath = async (
  trx: Transaction<DatabaseSchema>,
  { workspaceId, rootId }: Scope,
  nodeId: string
) => {
  const { rows } = await sql<{ id: string }>`
    with recursive path(id, parent_id, depth) as (
      select id, parent_id, 1 from nodes
      where id = ${nodeId} and workspace_id = ${workspaceId}
      union all
      select parent.id, parent.parent_id, path.depth + 1
      from path join nodes parent on parent.id = path.parent_id
      where parent.workspace_id = ${workspaceId}
        and parent.root_id = ${rootId}
        and path.depth < ${maxDepth}
    )
    select id from path order by depth desc`.execute(trx);
  return rows.map((row) => row.id);
};

/** What the opened node shows inside it, apart from the rows of a database. */
const readShown = async (
  trx: Transaction<DatabaseSchema>,
  { workspaceId, rootId }: Scope,
  nodeId: string,
  type: string
) => {
  const named = new Set<string>();
  const namedViews: string[] = [];
  const document = await trx
    .selectFrom('documents')
    .select('content')
    .where('id', '=', nodeId)
    .where('workspace_id', '=', workspaceId)
    .executeTakeFirst();
  const content = document?.content as DocumentContent | undefined;
  for (const block of Object.values(content?.blocks ?? {})) {
    if (!['database', 'page', 'folder', 'file'].includes(block.type)) continue;
    const source = block.attrs?.sourceDatabaseId;
    named.add(typeof source === 'string' && source ? source : block.id);
    if (typeof block.attrs?.sourceViewId === 'string')
      namedViews.push(block.attrs.sourceViewId);
  }

  // A page may name something of another space. That space has its own access
  // and its own stream, and is asked for by itself.
  const found = named.size
    ? await trx
        .selectFrom('nodes as n')
        .select(['n.id', 'n.type'])
        .where('n.id', 'in', [...named])
        .where('n.workspace_id', '=', workspaceId)
        .where('n.root_id', '=', rootId)
        .where(nodeOutsideConversations(sql.ref('n.id'), workspaceId))
        .orderBy(sql`n.type <> 'database'`)
        .orderBy('n.id')
        .limit(nodeAheadHeldLimit)
        .execute()
    : [];
  const databases = found
    .filter((node) => node.type === 'database')
    .map((node) => node.id)
    .slice(0, maxDatabases);

  const parents = type === 'database' ? [nodeId, ...databases] : databases;
  const views = parents.length
    ? await trx
        .selectFrom('nodes')
        .select('id')
        .where('parent_id', 'in', parents)
        .where('workspace_id', '=', workspaceId)
        .where('root_id', '=', rootId)
        .where('type', '=', 'database_view')
        // The view an embed opens on comes before the other tabs.
        .orderBy(sql`id = any(${namedViews}::text[])`, 'desc')
        .orderBy('id')
        .limit(nodeAheadHeldLimit)
        .execute()
    : [];
  return {
    databases,
    views: views.map((view) => view.id),
    others: found
      .filter((node) => node.type !== 'database')
      .map((node) => node.id),
  };
};
