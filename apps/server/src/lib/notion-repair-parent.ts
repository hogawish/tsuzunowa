import { sql } from 'kysely';

import {
  extractNodeName,
  extractNodeRole,
  getNodeModel,
  type Node,
  type NotionRepairFollowupInput,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { AccountContext } from '@colanode/server/types/api';

import {
  persistRepairAttributes,
  readRepairNode,
  readRepairUser,
  repairConflict,
  repairUnavailable,
  sameRepairAccess,
  type RepairContext,
  type RepairPreview,
} from './notion-repair-context';

/** Moving is for those who manage the Space, although others can edit it. */
export const managesSpace = (user: RepairContext['user'], nodes: Node[]) =>
  nodes[0]?.type === 'space' &&
  extractNodeRole(nodes[0], user.id, user.groupRoles) === 'admin';

export async function listMoveDestinations(
  workspaceId: string,
  account: AccountContext,
  nodeId: string,
  parentId: string,
  cursor?: string
) {
  return database
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute(async (trx) => {
      const user = await readRepairUser(trx, workspaceId, account, false);
      if (!user) throw repairUnavailable();
      const ctx = { trx, user, lock: false };
      const source = await readRepairNode(ctx, nodeId);
      const target = await readRepairNode(ctx, parentId);
      if (
        (source.node.type !== 'page' && source.node.type !== 'database') ||
        !['space', 'page', 'folder'].includes(target.node.type) ||
        !hasConsistentPath(source.tree) ||
        !hasConsistentPath(target.tree) ||
        ![source, target].every(({ nodes }) => managesSpace(user, nodes)) ||
        target.tree.some((node) => node.id === nodeId)
      )
        throw repairUnavailable();
      const model = getNodeModel(source.node.type);
      const next = { ...source.node, parentId };
      if (
        !model.canUpdateAttributes({
          user,
          tree: source.nodes,
          node: source.node,
          attributes: next,
        }) ||
        !model.canCreate({ user, tree: target.nodes, attributes: next })
      )
        throw repairUnavailable();
      // Page and folder children inherit the checked parent's editing grant.
      // Exclude published nodes and the moving branch before pagination.
      const pageSize = 40;
      const rows = await trx
        .selectFrom('nodes')
        .select(['id', 'type', 'attributes'])
        .where('workspace_id', '=', workspaceId)
        .where('root_id', '=', target.row.root_id)
        .where('parent_id', '=', parentId)
        .where('type', 'in', ['page', 'folder'])
        .where('id', '!=', nodeId)
        .where('id', '>', cursor ?? '')
        .where(sql<boolean>`coalesce(attributes->>'publicationId', '') = ''`)
        .orderBy('id')
        .limit(pageSize + 1)
        .execute();
      return {
        items: rows.slice(0, pageSize).map((row) => ({
          id: row.id,
          kind: row.type === 'page' ? ('page' as const) : ('folder' as const),
          name: extractNodeName(row.attributes),
        })),
        nextCursor: rows.length > pageSize ? rows[pageSize - 1]!.id : null,
      };
    });
}

export async function previewParentRepair(
  ctx: RepairContext,
  candidate: Extract<NotionRepairFollowupInput, { kind: 'parent' }>
): Promise<RepairPreview> {
  if (ctx.lock) await lockHierarchy(ctx, candidate.nodeId);
  const source = await readRepairNode(ctx, candidate.nodeId);
  const target = await readRepairNode(ctx, candidate.parentId);
  const sourceAttributes = source.row.attributes;
  if (sourceAttributes.type !== 'page' && sourceAttributes.type !== 'database')
    throw repairUnavailable();
  const next = { ...source.node, parentId: target.node.id };
  const model = getNodeModel(source.node.type);
  if (
    ![source, target].every(({ nodes }) => managesSpace(ctx.user, nodes)) ||
    !model.canUpdateAttributes({
      user: ctx.user,
      tree: source.nodes,
      node: source.node,
      attributes: next,
    }) ||
    !model.canCreate({ user: ctx.user, tree: target.nodes, attributes: next })
  )
    throw repairUnavailable();

  const details = {
    currentPath: source.tree.map((node) => node.id),
    proposedPath: [...target.tree.map((node) => node.id), source.row.id],
    previousParentId: source.row.parent_id,
    nodeName: sourceAttributes.name,
    parentId: target.row.id,
    parentName: 'name' in target.node ? target.node.name : null,
  };
  const blocked = (reason: string): RepairPreview => ({
    status: 'blocked',
    version: null,
    details: { ...details, reason },
  });
  if (!hasConsistentPath(source.tree) || !hasConsistentPath(target.tree))
    return blocked('inconsistent-ancestry');
  if (source.row.root_id !== target.row.root_id)
    return blocked('different-space');
  if (!['space', 'page', 'folder', 'record'].includes(target.node.type))
    return blocked('unsupported-parent');
  if (target.tree.some((node) => node.id === source.row.id))
    return blocked('cycle');
  if (source.row.parent_id === target.row.id)
    return {
      status: 'already-applied',
      version: null,
      details: { ...details, access: 'unchanged' },
    };
  if (source.row.parent_id !== candidate.originalParentId)
    return blocked('parent-changed');
  if (ctx.lock) {
    // Share grants and invitations have a foreign key to their node. Lock the
    // affected ancestor nodes against new grants while checking access.
    const ancestors = new Map(
      [...source.tree, ...target.tree].map((row) => [row.id, row.revision])
    );
    const locked = await ctx.trx
      .selectFrom('nodes')
      .select(['id', 'revision'])
      .where('id', 'in', [...ancestors.keys()])
      .orderBy('id')
      .forUpdate()
      .execute();
    if (
      locked.length !== ancestors.size ||
      locked.some((row) => ancestors.get(row.id) !== row.revision)
    )
      return blocked('ancestry-changed');
  }
  if (!(await sameRepairAccess(ctx, source.nodes, [...target.nodes, next])))
    return blocked('inherited-access-changes');

  const ids = await readSubtree(ctx, source.row.id);
  if (ids.includes(target.row.id)) return blocked('cycle');

  const query = ctx.trx
    .selectFrom('nodes')
    .select(['id', 'revision', 'root_id'])
    .where('workspace_id', '=', ctx.user.workspaceId)
    .where('id', '=', sql<string>`any(${ids}::varchar[])`)
    .orderBy('id');
  const descendants = await (ctx.lock ? query.forShare() : query).execute();
  if (
    descendants.length !== ids.length ||
    descendants.some((row) => row.root_id !== source.row.root_id)
  )
    return blocked('mixed-subtree-roots');

  return {
    status: 'ready',
    version: [
      source.tree.map((node) => [node.id, node.revision]),
      target.tree.map((node) => [node.id, node.revision]),
      descendants.map((row) => [row.id, row.revision]),
    ],
    details: { ...details, access: 'unchanged', subtreeCount: ids.length },
    apply: async () => {
      // Make transactions with an older, fixed snapshot retry rather than
      // giving them permission to construct paths from expired ancestry.
      await ctx.trx
        .updateTable('node_paths')
        .set({ level: 0 })
        .where('workspace_id', '=', ctx.user.workspaceId)
        .where('ancestor_id', '=', source.row.root_id)
        .where('descendant_id', '=', source.row.root_id)
        .executeTakeFirstOrThrow();
      // Keep the stored attributes intact except for the parent. The mapped
      // node also contains database metadata that must not enter the CRDT.
      const event = await persistRepairAttributes(ctx, source.row, {
        ...sourceAttributes,
        parentId: target.row.id,
      });
      await rebuildPaths(ctx, ids);
      return [event];
    },
  };
}

/** The item and everything below it. */
export async function readSubtree(ctx: RepairContext, id: string) {
  const { rows } = await sql<{ id: string }>`
    with recursive descendants(id) as (
      select id from nodes where id = ${id} and workspace_id = ${ctx.user.workspaceId}
      union
      select child.id from nodes child join descendants d on child.parent_id = d.id
      where child.workspace_id = ${ctx.user.workspaceId}
    )
    select id from descendants order by id
  `.execute(ctx.trx);
  return rows.map((row) => row.id);
}

/**
 * Rebuilds the paths of an entire subtree, in the same transaction as the
 * collaborative move.
 */
export async function rebuildPaths(ctx: RepairContext, ids: string[]) {
  await ctx.trx
    .deleteFrom('node_paths')
    .where('workspace_id', '=', ctx.user.workspaceId)
    .where('descendant_id', '=', sql<string>`any(${ids}::varchar[])`)
    .execute();
  const inserted = await sql`
    with recursive ancestry(ancestor_id,descendant_id,parent_id,level,visited) as (
      select id, id, parent_id, 0, array[id]::varchar[]
      from nodes where id = any(${ids}::varchar[]) and workspace_id = ${ctx.user.workspaceId}
      union all
      select parent.id, a.descendant_id, parent.parent_id, a.level+1, a.visited || parent.id
      from ancestry a join nodes parent on parent.id = a.parent_id
      where parent.workspace_id = ${ctx.user.workspaceId} and not parent.id = any(a.visited)
    )
    insert into node_paths(ancestor_id,descendant_id,workspace_id,level)
    select ancestor_id,descendant_id,${ctx.user.workspaceId},level from ancestry
  `.execute(ctx.trx);
  if (Number(inserted.numAffectedRows ?? 0) < ids.length)
    throw repairConflict('Could not rebuild the moved items’ ancestry.');
}

async function lockHierarchy(ctx: RepairContext, id: string) {
  const source = await readRepairNode({ ...ctx, lock: false }, id);
  const rootId = source.row.root_id;
  const fence = await ctx.trx
    .selectFrom('node_paths')
    .select('level')
    .where('workspace_id', '=', ctx.user.workspaceId)
    .where('ancestor_id', '=', rootId)
    .where('descendant_id', '=', rootId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (fence?.level !== 0)
    throw repairConflict('The Space ancestry is unavailable.');
  // The caller uses READ COMMITTED so the tree selected after taking the
  // fence includes children committed while it was waiting.
}

export function hasConsistentPath(
  tree: Array<{ id: string; parent_id: string | null; root_id: string }>
) {
  return (
    tree[0]?.id === tree[0]?.root_id &&
    tree.every(
      (row, index) =>
        row.parent_id === (tree[index - 1]?.id ?? null) &&
        row.root_id === tree[0]?.id
    )
  );
}
