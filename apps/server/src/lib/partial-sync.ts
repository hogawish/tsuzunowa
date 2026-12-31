import { createHash } from 'node:crypto';

import { sql, type Kysely } from 'kysely';
import { isEqual } from 'lodash-es';

import {
  AccountStatus,
  extractNodeRole,
  getNodeModel,
  type Node,
  type NodeAttributes,
  type NodeType,
  type RichTextContent,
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
  return { generation, anchors, nodes };
};

const snapshot = () =>
  database
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only');

export const listPartialSyncRoots = async (workspace: WorkspaceContext) => {
  if (!config.partialPageSync) return [];
  const candidates = await snapshot().execute(async (db) => {
    const { rows } = await sql<{ root_id: string }>`
      SELECT page.root_id FROM page_shares share
      JOIN nodes page ON page.id = share.page_id AND page.root_id = share.partial_sync_root_id
      WHERE share.viewer_id = ${workspace.user.id} AND page.workspace_id = ${workspace.id}
        AND share.include_everything
      UNION
      SELECT page.root_id FROM group_partial_sync_consents consent
      JOIN nodes page ON page.id = consent.page_id AND page.root_id = consent.root_id
      WHERE consent.user_id = ${workspace.user.id} AND page.workspace_id = ${workspace.id}
      ORDER BY root_id
    `.execute(db);

    const roots = [];
    for (const { root_id } of rows) {
      const scope = await readPartialSyncScope(db, workspace, root_id);
      if (scope)
        roots.push({
          rootId: root_id,
          anchors: scope.anchors,
          generation: scope.generation,
        });
    }
    return roots;
  });
  if (!candidates.length) return [];
  return snapshot().execute(async (db) => {
    const confirmed = [];
    for (const root of candidates) {
      const scope = await readPartialSyncScope(db, workspace, root.rootId);
      if (scope?.generation === root.generation) confirmed.push(root);
    }
    return confirmed;
  });
};

const canDeliverNodeAttributes = async (
  db: Db,
  workspaceId: string,
  rootId: string,
  attributes: NodeAttributes,
  scope: Map<string, ScopeNode>
): Promise<boolean> => {
  if (attributes.metadata && Object.keys(attributes.metadata).length)
    return false;
  if (attributes.type === 'database') {
    // Type conversion deliberately retains old options for full Space clients.
    return Object.values(attributes.fields).every(
      (field) => !('previous' in field && field.previous?.length)
    );
  }
  if (attributes.type !== 'record') return true;
  if (scope.get(attributes.databaseId)?.type !== 'database') return false;
  const database = await db
    .selectFrom('nodes')
    .select('attributes')
    .where('workspace_id', '=', workspaceId)
    .where('root_id', '=', rootId)
    .where('id', '=', attributes.databaseId)
    .executeTakeFirst();
  if (database?.attributes.type !== 'database') return false;
  const currentFields = database.attributes.fields;
  // A row can retain values under keys used by deleted or converted fields.
  return Object.keys(attributes.fields).every((id) =>
    Object.hasOwn(currentFields, id)
  );
};

// Reference renderers resolve names and data separately. A checkpoint cannot
// carry an embedded snapshot of another object's name or contents.
const referenceAttributes: Record<
  string,
  Record<string, 'string' | 'boolean' | 'number'>
> = {
  page: { id: 'string' },
  database: {
    id: 'string',
    inline: 'boolean',
    linked: 'boolean',
    sourceDatabaseId: 'string',
    sourceViewId: 'string',
  },
  file: { id: 'string', imageAlign: 'string', imageWidth: 'number' },
  mention: { id: 'string', target: 'string' },
};

const canDeliverReference = ({
  type,
  attrs,
}: {
  type: string;
  attrs?: Record<string, unknown> | null;
}) => {
  if (!attrs || !Object.hasOwn(referenceAttributes, type)) return true;
  const allowed = referenceAttributes[type]!;
  return Object.entries(attrs).every(
    ([key, value]) =>
      Object.hasOwn(allowed, key) &&
      (value === null || typeof value === allowed[key])
  );
};

const canDeliverBody = (body: RichTextContent) =>
  Object.values(body.blocks).every(
    (block) =>
      canDeliverReference(block) &&
      (block.content?.every(canDeliverReference) ?? true)
  );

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
              .select(['id', 'revision', 'attributes as content'])
              .where('id', '=', sql<string>`ANY(${ids}::varchar[])`)
              .where('revision', '>', after)
              .where('revision', '<=', upper)
              .orderBy('revision')
              .limit(pageSize)
              .execute()
          : await db
              .selectFrom('documents')
              .select(['id', 'revision', 'content'])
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
        const schema =
          stream === 'nodes' ? model.attributesSchema : model.documentSchema;
        if (!schema) continue;
        if (
          stream === 'nodes' &&
          !(await canDeliverNodeAttributes(
            db,
            workspace.id,
            rootId,
            row.content as NodeAttributes,
            nodes
          ))
        ) {
          items.push({ id: row.id, revision: row.revision, state: null });
          continue;
        }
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
          updates.map(({ data }) => data),
          (object) => {
            const parsed = schema.safeParse(object);
            return (
              parsed.success &&
              isEqual(parsed.data, object) &&
              isEqual(object, row.content) &&
              (stream === 'nodes' ||
                canDeliverBody(parsed.data as RichTextContent))
            );
          },
          stream === 'documents' ? row.id : undefined
        );
        // A state that does not match the supported persisted model cannot be
        // forwarded. The response tells the client to drop this local state.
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
