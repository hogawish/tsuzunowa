import { sql } from 'kysely';
import ms from 'ms';

import {
  type DeletedNode,
  type DeletedNodeRestoreResult,
  extractNodeCollaborators,
  getIdType,
  getNodeModel,
  IdType,
  UserStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { SelectNode } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import {
  findPlace,
  getTrashName,
  readTrashedNode,
  type TrashedNode,
} from '@colanode/server/lib/deleted-node-access';
import {
  anyOf,
  collectDeletion,
  hasParentIn,
  lockDeletion,
  nodeColumns,
  putInBody,
  writeTrash,
} from '@colanode/server/lib/deleted-nodes';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  publishGroupChanges,
  reconcileGroupCollaborations,
} from '@colanode/server/lib/groups';
import { createLogger } from '@colanode/server/lib/logger';
import { renewHistory } from '@colanode/server/lib/node-history';
import {
  persistRepairAttributes,
  readRepairNode,
  readRepairUser,
  repairConflict,
  repairUnavailable,
  type RepairContext,
} from '@colanode/server/lib/notion-repair-context';
import {
  hasConsistentPath,
  rebuildPaths,
} from '@colanode/server/lib/notion-repair-parent';
import { jobService } from '@colanode/server/services/job-service';
import type { AccountContext } from '@colanode/server/types/api';
import type { Event } from '@colanode/server/types/events';

const logger = createLogger('server:lib:deleted-node-restore');

const ATTEMPTS = 5;

const fetchDeletion = ({ trx }: Pick<RepairContext, 'trx'>, nodeId: string) =>
  trx
    .selectFrom('node_deletions')
    .selectAll()
    .where('node_id', '=', nodeId)
    .executeTakeFirst();

export const readDeletedNode = async (
  workspaceId: string,
  account: AccountContext,
  nodeId: string
): Promise<DeletedNode> =>
  database
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const user = await readRepairUser(trx, workspaceId, account, false);
      if (!user) throw repairUnavailable();
      const ctx = { trx, user, lock: false };
      const trashed = await readTrashedNode(
        ctx,
        await fetchDeletion(ctx, nodeId)
      );
      await findPlace(ctx, trashed);
      const { deletion, held, canDeleteForever } = trashed;
      const { count } = await trx
        .selectFrom('deleted_nodes')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('deletion_id', '=', nodeId)
        .where('id', '!=', nodeId)
        // A view is part of its database to whoever reads the number.
        .where(sql<string>`attributes->>'type'`, '!=', 'database_view')
        .executeTakeFirstOrThrow();
      return {
        id: nodeId,
        type: held.attributes.type,
        name: getTrashName(held),
        deletedAt: deletion.deleted_at.toISOString(),
        deletedBy: deletion.deleted_by,
        expiresAt: new Date(
          deletion.deleted_at.getTime() + ms('1 day') * config.trash.days
        ).toISOString(),
        itemCount: Number(count),
        canDeleteForever,
      };
    });

/** Somebody else restored it, for a person who can open it. */
const isRestored = (
  workspaceId: string,
  account: AccountContext,
  nodeId: string
) =>
  database.transaction().execute(async (trx) => {
    const deletion = await fetchDeletion({ trx }, nodeId);
    if (!deletion?.restored_at) return false;
    const user = await readRepairUser(trx, workspaceId, account, false);
    if (!user) throw repairUnavailable();
    await readRepairNode({ trx, user, lock: false }, nodeId);
    return true;
  });

/** Brings back what was deleted, with all it held, or nothing. */
export const restoreDeletedNode = async (
  workspaceId: string,
  account: AccountContext,
  nodeId: string
): Promise<DeletedNodeRestoreResult> => {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (await isRestored(workspaceId, account, nodeId))
      return { status: 'unchanged', movedTo: null };
    // Nobody else can make the server do the work below.
    await readDeletedNode(workspaceId, account, nodeId);
    await collectDeletion(nodeId);
    const result = await writeTrash((trx) =>
      writeRestore(trx, workspaceId, account, nodeId)
    );
    if (!result) continue;
    for (const publish of result.publish) publish();
    return { status: 'restored', movedTo: result.movedTo };
  }
  throw repairConflict('This is being changed. Try again in a moment.');
};

/** Null means that something changed, and it has to start over. */
const writeRestore = async (
  trx: RepairContext['trx'],
  workspaceId: string,
  account: AccountContext,
  nodeId: string
) => {
  const isSpace = getIdType(nodeId) === IdType.Space;
  // What the groups give is worked out below. Nobody may change it meanwhile.
  if (isSpace)
    await trx
      .selectFrom('workspaces')
      .select('id')
      .where('id', '=', workspaceId)
      .forUpdate()
      .execute();
  const user = await readRepairUser(trx, workspaceId, account, true);
  if (!user) throw repairUnavailable();
  const ctx: RepairContext = { trx, user, lock: true };

  const seen = await readTrashedNode(ctx, await fetchDeletion(ctx, nodeId));
  const rootId = (await findPlace(ctx, seen))?.parent.root_id ?? nodeId;
  // Stops every write in the Space until this is done, as a move does.
  await trx
    .updateTable('node_paths')
    .set({ level: 0 })
    .where('workspace_id', '=', workspaceId)
    .where('ancestor_id', '=', rootId)
    .where('descendant_id', '=', rootId)
    .execute();
  const deletion = await lockDeletion(trx, nodeId);
  if (!deletion) return null;
  const trashed = await readTrashedNode(ctx, deletion);
  const place = await findPlace(ctx, trashed);
  if ((place?.parent.root_id ?? nodeId) !== rootId) return null;
  if (place && !(await checkPlace(ctx, trashed, place))) return null;
  const { rows: left } = await sql`
    SELECT 1 FROM nodes WHERE ${hasParentIn(nodeId)} LIMIT 1
  `.execute(trx);
  if (left.length > 0) return null;

  const ids = await insertNodes(ctx, nodeId, rootId);
  await trx
    .deleteFrom('node_tombstones')
    .where('id', '=', anyOf(ids))
    .where('root_id', '=', rootId)
    .execute();
  const isMoved = !!place && !place.isFormer;
  await renewHistory(trx, ids, rootId, isMoved ? nodeId : undefined);
  if (isMoved) {
    const row = await trx
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', nodeId)
      .executeTakeFirstOrThrow();
    await persistRepairAttributes(ctx, row, {
      ...row.attributes,
      parentId: place.parent.id,
    } as SelectNode['attributes']);
    // Their paths were built before it had a parent here.
    await rebuildPaths(ctx, ids);
  }
  await restoreRelated(ctx, ids, rootId, rootId === deletion.root_id);
  const publish = isSpace ? await restoreMembers(ctx, nodeId) : [];
  if (place?.isFormer && deletion.block)
    publish.push(await putInBody(trx, place.parent, deletion.block, user.id));

  await trx
    .deleteFrom('deleted_nodes')
    .where('deletion_id', '=', nodeId)
    .execute();
  await trx
    .updateTable('node_deletions')
    .set({ restored_at: new Date(), restored_by: user.id, block: null })
    .where('node_id', '=', nodeId)
    .execute();

  publish.push(() => {
    for (const event of eventsOf(ctx, nodeId, rootId)) eventBus.publish(event);
  });
  return {
    publish,
    movedTo: isMoved
      ? { id: place.parent.id, name: getTrashName(place.parent) }
      : null,
  };
};

/**
 * Whether it can go there now. Back where it was, being able to edit it is
 * enough. Anywhere else the person has to be able to add it.
 */
const checkPlace = async (
  ctx: RepairContext,
  { deletion, held }: TrashedNode,
  { parent, isFormer }: NonNullable<Awaited<ReturnType<typeof findPlace>>>
) => {
  const { trx, user } = ctx;
  const { rows: tree } = await sql<
    Pick<SelectNode, 'id' | 'parent_id' | 'root_id'>
  >`
    SELECT nodes.id, nodes.parent_id, nodes.root_id FROM nodes
    JOIN node_paths ON node_paths.ancestor_id = nodes.id
    WHERE node_paths.descendant_id = ${parent.id}
    ORDER BY node_paths.level DESC
  `.execute(trx);
  // Something above the parent was deleted, and the parent goes next.
  if (!hasConsistentPath(tree)) return false;
  if (isFormer && parent.root_id === deletion.root_id) return true;
  const target = await readRepairNode(ctx, parent.id);
  if (
    !getNodeModel(held.attributes.type).canCreate({
      user,
      tree: target.nodes,
      attributes: held.attributes,
    })
  )
    throw repairUnavailable();
  return true;
};

/** Level by level, as the path of a node is built on that of its parent. */
const insertNodes = async (
  { trx }: RepairContext,
  nodeId: string,
  rootId: string
) => {
  const { rows } = await sql<{ id: string; level: number }>`
    WITH RECURSIVE inside (id, level) AS (
      SELECT ${nodeId}::varchar, 0
      UNION ALL
      SELECT held.id, inside.level + 1 FROM deleted_nodes held
      JOIN inside ON held.parent_id = inside.id
      WHERE held.deletion_id = ${nodeId}
    )
    SELECT id, level FROM inside ORDER BY level, id
  `.execute(trx);
  const levels: string[][] = [];
  for (const { id, level } of rows) (levels[level] ??= []).push(id);
  for (const ids of levels)
    await sql`
      INSERT INTO nodes (${nodeColumns})
      SELECT id, ${rootId}, workspace_id, revision, attributes, created_at,
        created_by, updated_at, updated_by
      FROM deleted_nodes WHERE id = ${anyOf(ids)} ORDER BY id
    `.execute(trx);
  const { count } = await trx
    .selectFrom('deleted_nodes')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('deletion_id', '=', nodeId)
    .executeTakeFirstOrThrow();
  if (Number(count) !== rows.length)
    throw new Error(`Some of what was in ${nodeId} has lost its place.`);
  return rows.map((row) => row.id);
};

/** The rows that ended with their node, and those that name its Space. */
const restoreRelated = async (
  { trx }: RepairContext,
  ids: string[],
  rootId: string,
  isSameSpace: boolean
) => {
  // Another Space has other people in it, so nobody is let in there.
  if (isSameSpace) {
    await sql`
      INSERT INTO page_shares
      SELECT share.* FROM deleted_nodes held,
        jsonb_populate_recordset(null::page_shares, held.page_shares) share
      JOIN users ON users.id = share.viewer_id
      WHERE held.id = ${anyOf(ids)} AND users.role <> 'none'
        AND users.status = ${UserStatus.Active}
      ON CONFLICT DO NOTHING
    `.execute(trx);
    await sql`
      INSERT INTO workspace_group_grants
      SELECT kept.* FROM deleted_nodes held,
        jsonb_populate_recordset(
          null::workspace_group_grants, held.group_grants) kept
      JOIN workspace_groups ON workspace_groups.id = kept.group_id
        AND workspace_groups.workspace_id = kept.workspace_id
      WHERE held.id = ${anyOf(ids)}
      ON CONFLICT DO NOTHING
    `.execute(trx);
  }
  await sql`
    INSERT INTO space_download_limits
    SELECT kept.* FROM deleted_nodes held,
      jsonb_populate_record(
        null::space_download_limits, held.download_limit) kept
    WHERE held.id = ${anyOf(ids)} AND held.download_limit IS NOT NULL
  `.execute(trx);

  // The versions that were sent for approval, and what became of them. Some
  // went with the draft, and the others say that it is gone.
  await sql`
    INSERT INTO content_reviews
    SELECT review.* FROM deleted_nodes held,
      jsonb_array_elements(held.content_reviews) kept,
      jsonb_populate_record(null::content_reviews, kept || jsonb_build_object(
        'source_deleted_at', CASE WHEN NOT EXISTS (
          SELECT 1 FROM nodes WHERE id = kept->>'node_id'
        ) THEN coalesce(kept->>'source_deleted_at', now()::text) END,
        'target_deleted_at', CASE WHEN NOT EXISTS (
          SELECT 1 FROM nodes WHERE id = kept->>'target_space_id'
        ) THEN coalesce(kept->>'target_deleted_at', now()::text) END
      )) review
    WHERE held.id = ${anyOf(ids)}
    ON CONFLICT DO NOTHING
  `.execute(trx);
  await sql`
    UPDATE content_reviews SET source_deleted_at = NULL
    WHERE node_id = ${anyOf(ids)} AND source_deleted_at IS NOT NULL
  `.execute(trx);
  await sql`
    UPDATE content_reviews SET target_deleted_at = NULL
    WHERE target_space_id = ${anyOf(ids)} AND target_deleted_at IS NOT NULL
  `.execute(trx);

  for (const [table, owner] of [
    ['node_interactions', 'node_id'],
    ['node_reactions', 'node_id'],
  ] as const)
    await sql`
      UPDATE ${sql.table(table)} SET root_id = ${rootId}
      WHERE ${sql.ref(owner)} = ${anyOf(ids)}
    `.execute(trx);
  await sql`
    UPDATE uploads SET root_id = ${rootId}
    WHERE file_id = ${anyOf(ids)} AND root_id <> ${rootId}
  `.execute(trx);
  // A device that read on while this was away has not heard of the archive.
  await sql`
    UPDATE node_archives
    SET revision = nextval('node_archives_revision_sequence')
    WHERE node_id = ${anyOf(ids)} AND archived_at IS NOT NULL
  `.execute(trx);
};

/** Lets the members of a Space in again, and those of its groups. */
const restoreMembers = async (
  { trx, user }: RepairContext,
  spaceId: string
): Promise<(() => void)[]> => {
  const { workspaceId } = user;
  const space = await trx
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', spaceId)
    .executeTakeFirstOrThrow();
  const roles = extractNodeCollaborators(space.attributes);
  const members = await trx
    .selectFrom('users')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', anyOf(Object.keys(roles)))
    .where('status', '=', UserStatus.Active)
    .where('role', '!=', 'none')
    .execute();
  if (members.length > 0)
    await trx
      .insertInto('collaborations')
      .values(
        members.map(({ id }) => ({
          node_id: spaceId,
          collaborator_id: id,
          workspace_id: workspaceId,
          role: roles[id]!,
          created_at: new Date(),
          created_by: user.id,
        }))
      )
      .execute();
  const changed = await reconcileGroupCollaborations(trx, workspaceId, user.id);
  return [
    () => {
      for (const { id } of members)
        eventBus.publish({
          type: 'collaboration.created',
          collaboratorId: id,
          nodeId: spaceId,
          workspaceId,
        });
      publishGroupChanges(workspaceId, changed);
    },
  ];
};

/** One of each kind is enough: a device reads on from its cursor. */
const eventsOf = (
  { user }: RepairContext,
  nodeId: string,
  rootId: string
): Event[] => {
  const place = { rootId, workspaceId: user.workspaceId };
  return [
    { type: 'node.archived', nodeId, ...place },
    { type: 'node.updated', nodeId, ...place },
    { type: 'document.update.created', documentId: nodeId, ...place },
    {
      type: 'node.interaction.updated',
      nodeId,
      collaboratorId: user.id,
      ...place,
    },
    {
      type: 'node.reaction.created',
      nodeId,
      collaboratorId: user.id,
      ...place,
    },
  ];
};

/** After this it cannot be restored. The cleanup removes the rest. */
export const deleteForever = async (
  workspaceId: string,
  account: AccountContext,
  nodeId: string
): Promise<void> => {
  const userId = await writeTrash(async (trx) => {
    const user = await readRepairUser(trx, workspaceId, account, true);
    if (!user) throw repairUnavailable();
    const { canDeleteForever } = await readTrashedNode(
      { trx, user, lock: true },
      await lockDeletion(trx, nodeId)
    );
    if (!canDeleteForever) throw repairUnavailable();
    await trx
      .updateTable('node_deletions')
      .set({ purging_at: new Date() })
      .where('node_id', '=', nodeId)
      .execute();
    return user.id;
  });
  try {
    await jobService.addJob({
      type: 'node.clean',
      nodeId,
      workspaceId,
      userId,
    });
  } catch (error) {
    // The scan finds it as well.
    logger.error(error, 'Could not queue the cleanup of a deleted node');
  }
};
