import { sql } from 'kysely';

import {
  extractNodeRole,
  getIdType,
  getNodeModel,
  getSpaceChildIndex,
  IdType,
  type Node,
  type SpaceMoveInput,
  type SpaceMovePreview,
  type SpaceMoveResult,
  type SpaceMoveShares,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { isArchived } from '@colanode/server/lib/archive-filter';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  allowsDownload,
  readSpaceDownloads,
} from '@colanode/server/lib/file-downloads';
import { renewHistory } from '@colanode/server/lib/node-history';
import {
  persistRepairAttributes,
  readRepairNode,
  readRepairUser,
  repairConflict,
  repairHash,
  repairUnavailable,
  type RepairContext,
} from '@colanode/server/lib/notion-repair-context';
import {
  hasConsistentPath,
  managesSpace,
  readSubtree,
  rebuildPaths,
} from '@colanode/server/lib/notion-repair-parent';
import { getPageAncestors } from '@colanode/server/lib/page-shares';
import {
  readMoveAudience,
  sortMoveContents,
} from '@colanode/server/lib/space-move-audience';
import type { AccountContext } from '@colanode/server/types/api';
import type { Event } from '@colanode/server/types/events';

const APPLY_ATTEMPTS = 3;

const anyOf = (ids: string[]) => sql<string>`any(${ids}::varchar[])`;

/**
 * Stops every write in the Spaces of a move until it is done. They are always
 * taken in the same order, so two moves in opposite directions cannot hold
 * one each. Changing the rows makes transactions that began earlier fail
 * instead of building on the old hierarchy.
 */
const lockSpaces = async (
  { trx, user }: RepairContext,
  candidate: SpaceMoveInput
) => {
  const rows = await trx
    .selectFrom('nodes')
    .select('root_id')
    .where('id', 'in', [candidate.nodeId, candidate.parentId])
    .where('workspace_id', '=', user.workspaceId)
    .execute();
  const rootIds = [...new Set(rows.map((row) => row.root_id))].sort();
  for (const rootId of rootIds)
    await trx
      .updateTable('node_paths')
      .set({ level: 0 })
      .where('workspace_id', '=', user.workspaceId)
      .where('ancestor_id', '=', rootId)
      .where('descendant_id', '=', rootId)
      .execute();
  return rootIds;
};

const planMove = async (ctx: RepairContext, candidate: SpaceMoveInput) => {
  const { trx, user } = ctx;
  const locked = ctx.lock ? await lockSpaces(ctx, candidate) : null;
  const source = await readRepairNode(ctx, candidate.nodeId);
  const target = await readRepairNode(ctx, candidate.parentId);
  const attributes = source.row.attributes;
  if (
    attributes.type !== 'page' &&
    attributes.type !== 'database' &&
    attributes.type !== 'folder'
  )
    throw repairUnavailable();

  const blocked = (reason: string) => ({ status: 'blocked' as const, reason });
  if (!hasConsistentPath(source.tree) || !hasConsistentPath(target.tree))
    return blocked('inconsistent-ancestry');

  const fromSpace = source.nodes[0]!;
  const toSpace = target.nodes[0]!;
  const next = { ...source.node, parentId: target.node.id };
  const model = getNodeModel(source.node.type);
  if (
    fromSpace.type !== 'space' ||
    toSpace.type !== 'space' ||
    ![source, target].every(({ nodes }) => managesSpace(user, nodes)) ||
    !model.canUpdateAttributes({
      user,
      tree: source.nodes,
      node: source.node,
      attributes: next,
    }) ||
    !model.canCreate({ user, tree: target.nodes, attributes: next })
  )
    throw repairUnavailable();
  const isSameSpace = fromSpace.id === toSpace.id;
  // Attachments move along, into a space that may let more people download.
  // Inside a space its own limit goes on to apply, so nothing is asked there.
  // Only managers get this far, and they always may. This keeps it true if
  // others are allowed to move pages one day.
  if (
    !isSameSpace &&
    !allowsDownload(
      await readSpaceDownloads(fromSpace.id, trx),
      extractNodeRole(source.nodes, user.id, user.groupRoles)
    )
  )
    throw repairUnavailable();
  if (
    !['space', 'page', 'folder'].includes(target.node.type) &&
    // The body of a row can show an item only from its own Space.
    !(
      isSameSpace &&
      target.node.type === 'record' &&
      attributes.type !== 'folder'
    )
  )
    return blocked('unsupported-parent');
  if (source.row.parent_id !== candidate.originalParentId)
    return blocked('parent-changed');
  if (source.row.parent_id === target.row.id) return blocked('same-parent');
  if (target.tree.some((row) => row.id === source.row.id))
    return blocked('cycle');
  if (
    locked &&
    [fromSpace.id, toSpace.id].some((rootId) => !locked.includes(rootId))
  )
    throw repairConflict('The hierarchy changed. Review the move again.');

  const ids = await readSubtree(ctx, source.row.id);
  // Devices do not follow what happens in an archive.
  const { archived } = await trx
    .selectNoFrom(
      sql<boolean>`${isArchived(sql`${target.row.id}::varchar`)} or exists (
        select 1 from node_archives
        where node_id = ${anyOf(ids)} and archived_at is not null
      ) or ${isArchived(sql`${source.row.id}::varchar`)}`.as('archived')
    )
    .executeTakeFirstOrThrow();
  if (archived) return blocked('archived');
  // A share or an invitation refers to its page, so locking the pages keeps
  // new ones out until the move is done.
  const ancestorIds = [...source.tree, ...target.tree].map((row) => row.id);
  const rows = trx
    .selectFrom('nodes')
    .select(['id', 'root_id', 'parent_id', 'type'])
    .where('workspace_id', '=', user.workspaceId)
    .where('id', '=', anyOf([...new Set([...ids, ...ancestorIds])]))
    .orderBy('id');
  const all = await (ctx.lock ? rows.forUpdate() : rows).execute();
  const moved = new Set(ids);
  if (all.some((row) => moved.has(row.id) && row.root_id !== fromSpace.id))
    return blocked('mixed-subtree-roots');

  const people = await trx
    .selectFrom('page_shares')
    .select(['page_id', 'viewer_id', 'role'])
    .where('page_id', '=', anyOf(ids))
    .orderBy('page_id')
    .orderBy('viewer_id')
    .execute();
  const groups = await trx
    .selectFrom('workspace_group_grants')
    .select(['target_id', 'group_id', 'role'])
    .where('workspace_id', '=', user.workspaceId)
    .where('target_id', '=', anyOf(ids))
    .orderBy('target_id')
    .orderBy('group_id')
    .execute();
  const invitations = await trx
    .selectFrom('page_invitations')
    .select(['page_id', 'email'])
    .where('page_id', '=', anyOf(ids))
    .orderBy('page_id')
    .orderBy('email')
    .execute();
  // Whoever accepts one of these will see the item as well, so it counts
  // although it names nobody the audience could show. An invitation to a page
  // does not reach past a folder, so it brings nobody into a moved one.
  const left = new Set(getPageAncestors(source.nodes));
  const joined =
    attributes.type === 'folder'
      ? []
      : getPageAncestors(target.nodes).filter((id) => !left.has(id));
  const { invitedAbove } = await trx
    .selectFrom('page_invitations')
    .select((eb) => eb.fn.count('email').distinct().as('invitedAbove'))
    .where('page_id', '=', anyOf(joined))
    .executeTakeFirstOrThrow();
  const index =
    candidate.after === undefined
      ? undefined
      : await readIndex(
          ctx,
          toSpace,
          target.row.id,
          source.row.id,
          candidate.after
        );
  if (index === null) return blocked('position-changed');
  const audience = await readMoveAudience(trx, {
    workspaceId: user.workspaceId,
    node: source.node,
    before: source.nodes.slice(0, -1),
    after: target.nodes,
    sharedIds: [
      ...people.map((row) => row.page_id),
      ...groups.map((row) => row.target_id),
    ],
    contents: sortMoveContents(
      all.filter((row) => moved.has(row.id)),
      source.row.id
    ),
  });

  return {
    status: 'ready' as const,
    // What the person was shown. An edit made meanwhile changes none of it.
    approval: repairHash([
      'space-move-v2',
      user.workspaceId,
      user.id,
      candidate,
      target.tree.map((row) => row.id),
      ids.length,
      people,
      groups,
      invitations,
      Number(invitedAbove),
      audience,
    ]),
    itemCount: ids.length,
    fromSpace: fromSpace.name,
    toSpace: toSpace.name,
    from: names(source.nodes.slice(0, -1)),
    to: names(target.nodes),
    isSameSpace,
    invitedAbove: Number(invitedAbove),
    shares: {
      people: new Set(people.map((row) => row.viewer_id)).size,
      groups: new Set(groups.map((row) => row.group_id)).size,
      invitations: invitations.length,
    },
    audience,
    move: {
      ids,
      node: source.row,
      attributes: { ...attributes, parentId: target.row.id },
      fromId: fromSpace.id,
      toId: toSpace.id,
      space: target.tree[0]!,
      index,
    },
  };
};

/** Where a child goes in the order that its Space keeps. */
const readIndex = async (
  { trx, user }: RepairContext,
  space: Extract<Node, { type: 'space' }>,
  parentId: string,
  childId: string,
  after: string | null
) => {
  const siblings = await trx
    .selectFrom('nodes')
    .select('id')
    .where('workspace_id', '=', user.workspaceId)
    .where('parent_id', '=', parentId)
    .execute();
  return getSpaceChildIndex(
    space.children ?? {},
    [...siblings.map(({ id }) => id), childId],
    childId,
    after
  );
};

const names = (nodes: Node[]) =>
  nodes.map((node) => ('name' in node && node.name) || 'Untitled');

type Move = Extract<
  Awaited<ReturnType<typeof planMove>>,
  { status: 'ready' }
>['move'];

const removeShares = async ({ trx, user }: RepairContext, ids: string[]) => {
  await trx
    .deleteFrom('page_shares')
    .where('page_id', '=', anyOf(ids))
    .execute();
  await trx
    .deleteFrom('workspace_group_grants')
    .where('workspace_id', '=', user.workspaceId)
    .where('target_id', '=', anyOf(ids))
    .execute();
  await trx
    .deleteFrom('page_invitations')
    .where('page_id', '=', anyOf(ids))
    .execute();
};

/** Below the item nothing but the paths changes inside a Space. */
const writeMoveInSpace = async (
  ctx: RepairContext,
  { ids, node, attributes }: Move
): Promise<Event[]> => {
  const event = await persistRepairAttributes(ctx, node, attributes);
  await rebuildPaths(ctx, ids);
  return [event];
};

const writeOrder = async (
  ctx: RepairContext,
  { node, space, index }: Move
): Promise<Event[]> => {
  if (!index || space.attributes.type !== 'space') return [];
  const { children } = space.attributes;
  return [
    await persistRepairAttributes(ctx, space, {
      ...space.attributes,
      children: {
        ...children,
        [node.id]: { ...children?.[node.id], id: node.id, index },
      },
    }),
  ];
};

const writeMoveToSpace = async (
  ctx: RepairContext,
  { ids, node, attributes, fromId, toId }: Move
): Promise<Event[]> => {
  const { trx, user } = ctx;
  const { workspaceId } = user;

  // Devices still reading the Space it leaves learn that it is gone. One that
  // it left behind on an earlier move out of the next Space no longer holds.
  await sql`
    DELETE FROM node_tombstones
    WHERE id = any(${ids}::varchar[]) AND root_id = ${toId}
  `.execute(trx);
  await sql`
    INSERT INTO node_tombstones
      (id, root_id, workspace_id, node_revision, deleted_at, deleted_by)
    SELECT id, root_id, workspace_id,
      -- Merging updates gives them a later revision than the node has.
      greatest(revision, (
        SELECT max(node_updates.revision) FROM node_updates
        WHERE node_updates.node_id = nodes.id
      )),
      now(), ${user.id}
    FROM nodes WHERE id = any(${ids}::varchar[])
    ON CONFLICT (id, root_id) DO UPDATE SET
      revision = excluded.revision, node_revision = excluded.node_revision,
      deleted_at = excluded.deleted_at, deleted_by = excluded.deleted_by
  `.execute(trx);

  await renewHistory(trx, ids, toId, node.id);
  await persistRepairAttributes(ctx, { ...node, root_id: toId }, attributes);

  const { rows: interactions } = await sql<{ collaborator_id: string }>`
    UPDATE node_interactions SET root_id = ${toId}
    WHERE node_id = any(${ids}::varchar[])
    RETURNING collaborator_id
  `.execute(trx);
  for (const [table, owner] of [
    ['node_reactions', 'node_id'],
    ['uploads', 'file_id'],
  ] as const)
    await sql`
      UPDATE ${sql.table(table)} SET root_id = ${toId}
      WHERE ${sql.ref(owner)} = any(${ids}::varchar[])
    `.execute(trx);

  await rebuildPaths(ctx, ids);
  const { rows: strays } = await sql`
    SELECT id FROM nodes
    WHERE id = any(${ids}::varchar[]) AND root_id <> ${toId} LIMIT 1
  `.execute(trx);
  if (strays.length > 0)
    throw repairConflict('Some of the items could not be moved.');

  // One event of each kind is enough: a device reads on from its cursor.
  const place = { rootId: toId, workspaceId };
  const recordId = ids.find((id) => getIdType(id) === IdType.Record);
  return [
    { type: 'node.updated', nodeId: node.id, ...place },
    {
      type: 'document.update.created',
      documentId: recordId ?? node.id,
      ...place,
    },
    ...Array.from(
      new Set(interactions.map(({ collaborator_id }) => collaborator_id)),
      (collaboratorId): Event => ({
        type: 'node.interaction.updated',
        nodeId: node.id,
        collaboratorId,
        ...place,
      })
    ),
    {
      type: 'node.reaction.created',
      nodeId: node.id,
      collaboratorId: user.id,
      ...place,
    },
    { type: 'node.moved', nodeId: node.id, previousRootId: fromId, ...place },
  ];
};

export const previewSpaceMove = async (
  workspaceId: string,
  account: AccountContext,
  candidate: SpaceMoveInput
): Promise<SpaceMovePreview> =>
  database
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const user = await readRepairUser(trx, workspaceId, account, false);
      if (!user) throw repairUnavailable();
      const plan = await planMove({ trx, user, lock: false }, candidate);
      if (plan.status === 'blocked') return plan;
      const { move: _, ...preview } = plan;
      return preview;
    });

const isBusy = (error: unknown) =>
  error instanceof Error &&
  'code' in error &&
  (error.code === '40001' || error.code === '40P01');

/** Moves all of it in one transaction, or nothing. */
export const applySpaceMove = async (
  workspaceId: string,
  account: AccountContext,
  candidate: SpaceMoveInput,
  shares: SpaceMoveShares,
  approval: string
): Promise<SpaceMoveResult> => {
  for (let attempt = 1; ; attempt++) {
    try {
      const { events, itemCount } = await database
        .transaction()
        // What is read after the locks has to include what they waited for.
        .setIsolationLevel('read committed')
        .execute(async (trx) => {
          const user = await readRepairUser(trx, workspaceId, account, true);
          if (!user) throw repairUnavailable();
          const ctx = { trx, user, lock: true };
          const plan = await planMove(ctx, candidate);
          if (plan.status === 'blocked' || plan.approval !== approval)
            throw repairConflict(
              'Something changed since you reviewed this move. Review it again.'
            );
          if (shares === 'remove') await removeShares(ctx, plan.move.ids);
          const write = plan.isSameSpace ? writeMoveInSpace : writeMoveToSpace;
          return {
            events: [
              ...(await write(ctx, plan.move)),
              ...(await writeOrder(ctx, plan.move)),
            ],
            itemCount: plan.itemCount,
          };
        });
      for (const event of events) eventBus.publish(event);
      return { status: 'applied', itemCount };
    } catch (error) {
      if (!isBusy(error)) throw error;
      if (attempt === APPLY_ATTEMPTS)
        throw repairConflict('The Spaces are busy. Try again in a moment.');
    }
  }
};
