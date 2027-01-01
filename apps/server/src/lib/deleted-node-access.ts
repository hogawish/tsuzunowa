import {
  extractNodeName,
  extractNodeRole,
  getIdType,
  getNodeModel,
  IdType,
} from '@colanode/core';
import type {
  SelectDeletedNode,
  SelectNode,
  SelectNodeDeletion,
} from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import { anyOf } from '@colanode/server/lib/deleted-nodes';
import { strongestRole } from '@colanode/server/lib/groups';
import { mapNode } from '@colanode/server/lib/nodes';
import {
  repairUnavailable,
  type RepairContext,
} from '@colanode/server/lib/notion-repair-context';

const conversations = [IdType.Chat, IdType.Channel, IdType.Message];

const readGroupIds = async ({
  trx,
  user,
}: Pick<RepairContext, 'trx' | 'user'>) => {
  const rows = await trx
    .selectFrom('workspace_group_members')
    .select('group_id')
    .where('workspace_id', '=', user.workspaceId)
    .where('user_id', '=', user.id)
    .execute();
  return new Set(rows.map((row) => row.group_id));
};

/** Whether these pages were shared with the person, or their group, to edit. */
const isSharedToEdit = async (ctx: RepairContext, pageIds: string[]) => {
  const { trx, user } = ctx;
  const groupIds = await readGroupIds(ctx);
  const [people, groups, kept] = await Promise.all([
    trx
      .selectFrom('page_shares')
      .select(['viewer_id', 'role'])
      .where('page_id', '=', anyOf(pageIds))
      .execute(),
    trx
      .selectFrom('workspace_group_grants')
      .select(['group_id', 'role'])
      .where('workspace_id', '=', user.workspaceId)
      .where('target_id', '=', anyOf(pageIds))
      .execute(),
    trx
      .selectFrom('deleted_nodes')
      .select(['page_shares', 'group_grants'])
      .where('workspace_id', '=', user.workspaceId)
      .where('id', '=', anyOf(pageIds))
      .execute(),
  ]);
  return (
    [...people, ...kept.flatMap((row) => row.page_shares ?? [])].some(
      (share) => share.viewer_id === user.id && share.role === 'editor'
    ) ||
    [...groups, ...kept.flatMap((row) => row.group_grants ?? [])].some(
      (grant) => groupIds.has(grant.group_id) && grant.role === 'editor'
    )
  );
};

export const isInConversation = (ids: string[]) =>
  ids.some((id) => conversations.includes(getIdType(id)));

/**
 * What something deleted was in, from the Space down, and the roles that the
 * groups of the person give there. Null once its Space is gone as well, which
 * has to be restored first.
 */
export const readPlaceOfDeleted = async (
  ctx: Pick<RepairContext, 'trx' | 'user'>,
  deletion: SelectNodeDeletion,
  held: SelectDeletedNode
) => {
  const { trx, user } = ctx;
  const groupRoles = { ...user.groupRoles };
  if (deletion.node_id === deletion.root_id) {
    // The groups that could open the Space. Their grants are kept with it.
    const groupIds = await readGroupIds(ctx);
    for (const grant of held.group_grants ?? [])
      if (groupIds.has(grant.group_id))
        groupRoles[held.id] = strongestRole(
          groupRoles[held.id],
          grant.role
        ) as (typeof groupRoles)[string];
    return { above: [], groupRoles };
  }
  const rows = await trx
    .selectFrom('nodes')
    .selectAll()
    .where('workspace_id', '=', user.workspaceId)
    .where('id', '=', anyOf(deletion.ancestor_ids))
    .execute();
  if (!rows.some((row) => row.id === deletion.root_id)) return null;
  return {
    above: deletion.ancestor_ids.flatMap((id) =>
      rows.filter((row) => row.id === id)
    ),
    groupRoles,
  };
};

export const asNode = (held: SelectDeletedNode) =>
  ({ ...held, type: held.attributes.type }) as SelectNode;

export type TrashedNode = {
  deletion: SelectNodeDeletion;
  held: SelectDeletedNode;
  canDeleteForever: boolean;
  /** The Space it was in, for its members. */
  spaceName: string | null;
};

/**
 * What the person may do with something in the trash. It counts what they can
 * do now, where it was and with the shares it had. Whoever could not edit it
 * there gets the same answer as for something that never was.
 */
export const readTrashedNode = async (
  ctx: RepairContext,
  deletion: SelectNodeDeletion | undefined
): Promise<TrashedNode> => {
  const { trx, user } = ctx;
  if (
    !deletion ||
    deletion.workspace_id !== user.workspaceId ||
    deletion.restored_at ||
    deletion.purging_at
  )
    throw repairUnavailable();
  const path = [...deletion.ancestor_ids, deletion.node_id];
  if (!config.chat.enabled && isInConversation(path)) throw repairUnavailable();
  const held = await trx
    .selectFrom('deleted_nodes')
    .selectAll()
    .where('id', '=', deletion.node_id)
    .executeTakeFirst();
  if (!held) throw repairUnavailable();

  const node = mapNode(asNode(held));
  const place = await readPlaceOfDeleted(ctx, deletion, held);
  if (!place) throw repairUnavailable();
  const { groupRoles } = place;
  const tree = [...place.above.map(mapNode), node];

  const model = getNodeModel(node.type);
  const context = { user: { ...user, groupRoles }, tree, node };
  let canRestore = model.canUpdateAttributes({
    ...context,
    attributes: held.attributes,
  });
  if (!canRestore && node.type === 'page' && !node.publicationId) {
    const start = path.findLastIndex((id) => getIdType(id) !== IdType.Page);
    canRestore = await isSharedToEdit(ctx, path.slice(start + 1));
  }
  if (!canRestore) throw repairUnavailable();
  const [root] = tree;
  const isMember = !!extractNodeRole(tree, user.id, groupRoles);
  return {
    deletion,
    held,
    canDeleteForever: model.canDelete(context),
    spaceName:
      isMember && root && root.id !== node.id
        ? (extractNodeName(root) ?? '')
        : null,
  };
};

/** These cannot be shown anywhere but in what they belong to. */
const needsItsParent = (type: string) =>
  ['record', 'database_view', 'file', 'channel'].includes(type);

/**
 * Where something from the trash goes: where it was or, if that is gone, into
 * the closest thing above it that is left.
 */
export const findPlace = async (
  { trx, user }: RepairContext,
  { deletion, held }: Pick<TrashedNode, 'deletion' | 'held'>
) => {
  if (!deletion.parent_id) return null;
  const above = await trx
    .selectFrom('nodes')
    .selectAll()
    .where('workspace_id', '=', user.workspaceId)
    .where('id', '=', anyOf([...deletion.ancestor_ids, deletion.parent_id]))
    .execute();
  const parent = above.find((row) => row.id === deletion.parent_id);
  if (parent) return { parent, isFormer: true };
  if (needsItsParent(held.attributes.type)) throw repairUnavailable();
  for (const id of deletion.ancestor_ids.toReversed()) {
    const row = above.find((other) => other.id === id);
    if (row && ['page', 'folder', 'space'].includes(row.type))
      return { parent: row, isFormer: false };
  }
  throw repairUnavailable();
};

export const getTrashName = ({ attributes }: SelectDeletedNode | SelectNode) =>
  extractNodeName(attributes) ?? '';
