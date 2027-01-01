import { createHash } from 'node:crypto';

import { sql, type Kysely } from 'kysely';

import {
  AccountStatus,
  extractNodeRole,
  getNodeModel,
  type Node,
  type NodeType,
  type GroupRoles,
  UserStatus,
  WorkspaceStatus,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import { getPageRoles, readUserGrants } from '@colanode/server/lib/groups';
import { readSyncPosition } from '@colanode/server/lib/sync-position';
import type { WorkspaceContext } from '@colanode/server/types/api';

type Db = Kysely<DatabaseSchema>;
type ScopeNode = { id: string; parent_id: string | null; type: NodeType };
type SyncScope = {
  generation: string;
  anchors: string[];
  nodes: ScopeNode[];
  roles: GroupRoles;
};

// The bounds apply to a delivery batch, not to the size of a shared branch.
const pageSize = 24;
const deliveredNodeTypes = [
  'page',
  'folder',
  'database',
  'database_view',
  'record',
  'file',
];

export const readPartialSyncScope = async (
  db: Db,
  workspace: WorkspaceContext,
  rootId: string
): Promise<SyncScope | null> => {
  if (!config.partialPageSync) return null;

  const { id: workspaceId, user } = workspace;
  const root = await db
    .selectFrom('nodes as space')
    .innerJoin('users as user', 'user.workspace_id', 'space.workspace_id')
    .innerJoin('workspaces as workspace', 'workspace.id', 'space.workspace_id')
    .innerJoin('accounts as account', 'account.id', 'user.account_id')
    .select(['space.id', 'space.attributes'])
    .where('space.id', '=', rootId)
    .where('space.root_id', '=', rootId)
    .where('space.workspace_id', '=', workspaceId)
    .where('space.type', '=', 'space')
    .where('space.parent_id', 'is', null)
    .where('user.id', '=', user.id)
    .where('user.account_id', '=', user.accountId)
    .where('user.status', '=', UserStatus.Active)
    .where('user.role', '!=', 'none')
    .where('workspace.status', '=', WorkspaceStatus.Active)
    .where('account.status', '=', AccountStatus.Active)
    .executeTakeFirst();
  if (!root) return null;

  const { spaceRoles, pages } = await readUserGrants(
    workspaceId,
    user.id,
    db,
    false,
    rootId
  );
  const space = { ...root.attributes, type: 'space', id: root.id } as Node;
  if (!pages.length || extractNodeRole(space, user.id, spaceRoles)) return null;

  const roles = getPageRoles(pages);
  // Validate the live ancestry of each anchor. node_paths can trail moves.
  // The visited array bounds malformed/cyclic paths before we walk downward.
  const { rows: seeds } = await sql<{ id: string }>`
    WITH RECURSIVE ancestry(anchor_id, id, parent_id, visited) AS (
      SELECT id, id, parent_id, ARRAY[id]::varchar[]
      FROM nodes WHERE id = ANY(${Object.keys(roles)}::varchar[])
        AND workspace_id = ${workspaceId} AND root_id = ${rootId} AND type = 'page'
        AND NOT EXISTS (SELECT 1 FROM node_archives a
          WHERE a.node_id = nodes.id AND a.archived_at IS NOT NULL)
      UNION ALL
      SELECT child.anchor_id, parent.id, parent.parent_id, child.visited || parent.id
      FROM ancestry child JOIN nodes parent ON parent.id = child.parent_id
      WHERE parent.workspace_id = ${workspaceId} AND parent.root_id = ${rootId}
        AND (parent.id = ${rootId} OR parent.type = ANY(${deliveredNodeTypes}::varchar[]))
        AND NOT (parent.id = ANY(child.visited))
        AND NOT EXISTS (SELECT 1 FROM node_archives a
          WHERE a.node_id = parent.id AND a.archived_at IS NOT NULL)
    )
    SELECT anchor_id AS id FROM ancestry WHERE id = ${rootId} ORDER BY anchor_id
  `.execute(db);
  const anchors = seeds
    .filter(({ id }) =>
      extractNodeRole([space, { id, type: 'page' } as Node], user.id, roles)
    )
    .map(({ id }) => id);
  if (!anchors.length) return null;

  // Only validated anchors seed this walk. Each row is reached through a live
  // parent edge, and all supported descendants inherit the same allow.
  const { rows: nodes } = await sql<ScopeNode>`
    WITH RECURSIVE delivered(id, parent_id, type) AS (
      SELECT id, parent_id, type FROM nodes WHERE id = ANY(${anchors}::varchar[])
      UNION
      SELECT child.id, child.parent_id, child.type
      FROM delivered parent JOIN nodes child ON child.parent_id = parent.id
      WHERE child.workspace_id = ${workspaceId} AND child.root_id = ${rootId}
        AND child.type = ANY(${deliveredNodeTypes}::varchar[])
        AND NOT EXISTS (SELECT 1 FROM node_archives a
          WHERE a.node_id = child.id AND a.archived_at IS NOT NULL)
    )
    SELECT id, parent_id, type FROM delivered ORDER BY id
  `.execute(db);

  const generation = createHash('sha256')
    .update(
      JSON.stringify([
        workspaceId,
        user.id,
        rootId,
        anchors.map((id) => [id, roles[id]]),
        nodes.map(({ id, parent_id, type }) => [id, parent_id, type]),
      ])
    )
    .digest('hex');
  return { generation, anchors, nodes, roles };
};

const snapshot = () =>
  database
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only');

export const getPartialSyncScope = (
  workspace: WorkspaceContext,
  rootId: string
) =>
  config.partialPageSync
    ? snapshot().execute((db) => readPartialSyncScope(db, workspace, rootId))
    : Promise.resolve(null);

export const searchPartialSyncTitles = async (
  workspace: WorkspaceContext,
  rootId: string,
  query: string
) => {
  if (!config.partialPageSync) return [];
  const matches = await snapshot().execute(async (db) => {
    const scope = await readPartialSyncScope(db, workspace, rootId);
    if (!scope) return null;
    const ids = scope.nodes.map(({ id }) => id);
    const { rows } = await sql<{
      id: string;
      kind: 'page' | 'database' | 'record';
      name: string;
    }>`
      SELECT id, type AS kind, attributes->>'name' AS name
      FROM nodes
      WHERE workspace_id = ${workspace.id} AND root_id = ${rootId}
        AND id = ANY(${ids}::varchar[])
        AND type IN ('page', 'database', 'record')
        AND strpos(lower(attributes->>'name'), lower(${query}::text)) > 0
      ORDER BY NOT starts_with(lower(attributes->>'name'), lower(${query}::text)),
        attributes->>'name', id LIMIT 25
    `.execute(db);
    return { generation: scope.generation, rows };
  });
  if (!matches?.rows.length) return [];
  const scope = await getPartialSyncScope(workspace, rootId);
  return scope?.generation === matches.generation ? matches.rows : [];
};

export const readPartialSyncScopes = async (
  db: Db,
  workspace: WorkspaceContext
) => {
  if (!config.partialPageSync) return [];
  const { rows } = await sql<{ root_id: string }>`
      SELECT page.root_id FROM page_shares share
      JOIN nodes page ON page.id = share.page_id AND page.root_id = share.partial_sync_root_id
      WHERE share.viewer_id = ${workspace.user.id} AND page.workspace_id = ${workspace.id}
      UNION
      SELECT page.root_id FROM group_partial_sync_consents consent
      JOIN nodes page ON page.id = consent.page_id AND page.root_id = consent.root_id
      JOIN workspace_group_members member ON member.group_id = consent.group_id
      WHERE member.user_id = ${workspace.user.id} AND member.workspace_id = ${workspace.id}
        AND page.workspace_id = ${workspace.id}
      ORDER BY root_id
    `.execute(db);

  const roots = [];
  for (const { root_id } of rows) {
    const scope = await readPartialSyncScope(db, workspace, root_id);
    if (scope) roots.push({ rootId: root_id, ...scope });
  }
  return roots;
};

export const listPartialSyncRoots = async (workspace: WorkspaceContext) => {
  if (!config.partialPageSync) return [];
  const candidates = await snapshot().execute((db) =>
    readPartialSyncScopes(db, workspace)
  );
  if (!candidates.length) return [];
  return snapshot().execute(async (db) => {
    const confirmed = [];
    for (const root of candidates) {
      const scope = await readPartialSyncScope(db, workspace, root.rootId);
      if (scope?.generation === root.generation) {
        const { rootId, anchors, generation } = root;
        confirmed.push({ rootId, anchors, generation });
      }
    }
    return confirmed;
  });
};

type PartialSyncInput = {
  rootId: string;
  stream: 'nodes' | 'documents';
  generation?: string;
  after?: string;
};

type PartialSyncResult =
  | { status: 'unavailable' }
  | { status: 'reset'; generation: string }
  | {
      status: 'ok';
      generation: string;
      anchors: string[];
      cursor: string;
      items: { id: string; revision: string; state: string | null }[];
    };

export const readPartialSync = async (
  workspace: WorkspaceContext,
  input: PartialSyncInput
): Promise<PartialSyncResult> => {
  if (!config.partialPageSync) return { status: 'unavailable' };
  const { rootId, stream } = input;
  const table = stream === 'nodes' ? 'node_updates' : 'document_updates';
  const { revision: upper } = await readSyncPosition(table, rootId);

  const batch = await snapshot().execute(
    async (db): Promise<PartialSyncResult> => {
      const scope = await readPartialSyncScope(db, workspace, rootId);
      if (!scope) return { status: 'unavailable' };
      if (input.generation && input.generation !== scope.generation) {
        return { status: 'reset', generation: scope.generation };
      }

      const after = input.generation && input.after ? input.after : '0';
      const nodes = new Map(scope.nodes.map((node) => [node.id, node]));
      const ids = [...nodes.keys()];
      const rows =
        stream === 'nodes'
          ? await db
              .selectFrom('nodes')
              .select(['id', 'revision'])
              .where('id', '=', sql<string>`ANY(${ids}::varchar[])`)
              .where('revision', '>', after)
              .where('revision', '<=', upper)
              .orderBy('revision')
              .limit(pageSize)
              .execute()
          : await db
              .selectFrom('documents')
              .select(['id', 'revision'])
              .where('workspace_id', '=', workspace.id)
              .where('id', '=', sql<string>`ANY(${ids}::varchar[])`)
              .where('revision', '>', after)
              .where('revision', '<=', upper)
              .orderBy('revision')
              .limit(pageSize)
              .execute();

      const items = [];
      for (const row of rows) {
        const node = nodes.get(row.id)!;
        const model = getNodeModel(node.type);
        if (stream === 'documents' && !model.documentSchema) continue;
        const updates =
          stream === 'nodes'
            ? await db
                .selectFrom('node_updates')
                .select('data')
                .where('node_id', '=', row.id)
                .where('workspace_id', '=', workspace.id)
                .where('root_id', '=', rootId)
                .where('revision', '<=', row.revision)
                .orderBy('revision')
                .execute()
            : await db
                .selectFrom('document_updates')
                .select('data')
                .where('document_id', '=', row.id)
                .where('workspace_id', '=', workspace.id)
                .where('root_id', '=', rootId)
                .where('revision', '<=', row.revision)
                .orderBy('revision')
                .execute();
        const state = YDoc.createSyncCheckpoint(
          updates.map(({ data }) => data)
        );
        // Pending Yjs updates have not undergone GC and must not be sent.
        items.push({
          id: row.id,
          revision: row.revision,
          state: state && encodeState(state),
        });
      }

      const cursor =
        rows.length === pageSize
          ? rows[rows.length - 1]!.revision
          : BigInt(after) > BigInt(upper)
            ? after
            : upper;
      return {
        status: 'ok',
        generation: scope.generation,
        anchors: scope.anchors,
        cursor,
        items,
      };
    }
  );

  if (batch.status !== 'ok') return batch;
  // Repeat the authorization on a fresh snapshot after serialization work.
  // A scope change also invalidates empty batches and all old cursors.
  const current = await snapshot().execute((db) =>
    readPartialSyncScope(db, workspace, rootId)
  );
  if (!current) return { status: 'unavailable' };
  if (current.generation !== batch.generation) {
    return { status: 'reset', generation: current.generation };
  }
  return batch;
};
