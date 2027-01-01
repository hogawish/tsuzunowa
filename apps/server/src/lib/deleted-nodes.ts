import { sql, type RawBuilder, type Transaction } from 'kysely';
import { cloneDeep } from 'lodash-es';

import {
  type Block,
  type DocumentContent,
  generateFractionalIndex,
  generateId,
  getIdType,
  getNodeModel,
  IdType,
  type NodeAttributes,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema, SelectNode } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import { persistDocumentUpdate } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import { createLogger } from '@colanode/server/lib/logger';
import {
  fetchNodeUpdates,
  waitForSpaceMoves,
} from '@colanode/server/lib/nodes';

/*
 * Something deleted leaves `nodes` at once and is kept in `deleted_nodes`, to
 * be restored or, when its time is over, deleted forever.
 *
 * Whoever changes both takes the Space first (its row in `node_paths`), then
 * the deletion, then the nodes.
 */

const logger = createLogger('server:lib:deleted-nodes');

type Trx = Transaction<DatabaseSchema>;

const BATCH_SIZE = 1000;
const ATTEMPTS = 5;

export const anyOf = (ids: readonly string[]) =>
  sql<string>`any(${ids}::varchar[])`;

/** Every column of `nodes` that is not worked out from the others. */
export const nodeColumns = sql.raw(
  'id, root_id, workspace_id, revision, attributes, created_at, created_by, updated_at, updated_by'
);

const isBusy = (error: unknown) =>
  error instanceof Error &&
  'code' in error &&
  (error.code === '40001' || error.code === '40P01');

/** Runs it again when somebody else was at the same nodes. */
export const writeTrash = async <Result>(
  write: (trx: Trx) => Promise<Result>
): Promise<Result> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await database
        .transaction()
        // What is read after a lock has to include what it waited for.
        .setIsolationLevel('read committed')
        .execute(write);
    } catch (error) {
      if (!isBusy(error) || attempt === ATTEMPTS) throw error;
    }
  }
};

/**
 * Whether a deleted node can be restored for a while. What somebody said in a
 * chat goes at once, as they deleted it to take it back.
 */
export const isKeptWhenDeleted = (node: SelectNode, root: SelectNode) =>
  config.trash.days > 0 && node.type !== 'message' && root.type === 'space';

/**
 * Takes nodes out of `nodes`, with the rows that end with them. Their updates
 * leave the stream of the Space, so that no device is sent them.
 */
const holdNodes = async (trx: Trx, deletionId: string, wantedIds: string[]) => {
  await trx
    .selectFrom('nodes')
    .select('id')
    .where('id', '=', anyOf(wantedIds))
    .orderBy('id')
    .forUpdate()
    .execute();
  const rowsOf = (table: string, isOfNode: RawBuilder<unknown>) => sql`(
    SELECT jsonb_agg(to_jsonb(kept) - 'partial_sync_root_id') FROM ${sql.table(table)} kept
    WHERE ${isOfNode})`;
  const { rows: held } = await sql<{
    id: string;
    root_id: string;
    workspace_id: string;
  }>`
    INSERT INTO deleted_nodes (${nodeColumns}, deletion_id,
      page_shares, group_grants, content_reviews, download_limit)
    SELECT ${nodeColumns}, ${deletionId},
      ${rowsOf('page_shares', sql`kept.page_id = nodes.id`)},
      ${rowsOf(
        'workspace_group_grants',
        sql`kept.target_id = nodes.id AND kept.workspace_id = nodes.workspace_id`
      )},
      ${rowsOf(
        'content_reviews',
        sql`kept.node_id = nodes.id OR kept.published_node_id = nodes.id`
      )},
      (SELECT to_jsonb(kept) FROM space_download_limits kept
        WHERE kept.space_id = nodes.id)
    FROM nodes WHERE id = ${anyOf(wantedIds)}
    RETURNING id, root_id, workspace_id
  `.execute(trx);
  // Another deletion can have taken some of them while this one waited.
  const ids = held.map((row) => row.id);
  await sql`
    INSERT INTO node_tombstones
      (id, root_id, workspace_id, node_revision, deleted_at, deleted_by)
    SELECT held.id, held.root_id, held.workspace_id, held.revision, now(),
      deletion.deleted_by
    FROM deleted_nodes held
    JOIN node_deletions deletion ON deletion.node_id = held.deletion_id
    WHERE held.id = ${anyOf(ids)}
    ON CONFLICT (id, root_id) DO UPDATE SET
      revision = excluded.revision, node_revision = excluded.node_revision,
      deleted_at = excluded.deleted_at, deleted_by = excluded.deleted_by
  `.execute(trx);
  await trx.deleteFrom('nodes').where('id', '=', anyOf(ids)).execute();

  for (const [table, owner] of [
    ['node_updates', 'node_id'],
    ['document_updates', 'document_id'],
    ['node_reactions', 'node_id'],
    ['node_interactions', 'node_id'],
  ] as const)
    await sql`
      UPDATE ${sql.table(table)} SET root_id = ${deletionId}
      WHERE ${sql.ref(owner)} = ${anyOf(ids)} AND root_id <> ${deletionId}
    `.execute(trx);
  // Worked out again from the members of the Space and its groups.
  await trx
    .deleteFrom('collaborations')
    .where('node_id', '=', anyOf(ids))
    .execute();
  return held;
};

/** Deletes a node, and keeps it. False if it is not in this Space any more. */
export const keepDeletedNode = async (
  node: SelectNode,
  ancestorIds: string[],
  userId: string
): Promise<boolean> =>
  writeTrash(async (trx) => {
    await waitForSpaceMoves(trx, node.root_id);
    const current = await trx
      .selectFrom('nodes')
      .select('id')
      .where('id', '=', node.id)
      .where('workspace_id', '=', node.workspace_id)
      .where('root_id', '=', node.root_id)
      .forUpdate()
      .executeTakeFirst();
    if (!current) return false;
    const deletion = {
      workspace_id: node.workspace_id,
      root_id: node.root_id,
      parent_id: node.parent_id,
      ancestor_ids: ancestorIds,
      deleted_by: userId,
    };
    await trx
      .insertInto('node_deletions')
      .values({ node_id: node.id, ...deletion })
      // It was restored since it was last deleted.
      .onConflict((conflict) =>
        conflict.column('node_id').doUpdateSet({
          ...deletion,
          deleted_at: sql`now()`,
          block: null,
          collected_at: null,
          purging_at: null,
          restored_at: null,
          restored_by: null,
        })
      )
      .execute();
    await holdNodes(trx, node.id, [node.id]);
    return true;
  });

/** Holds off everybody who restores, collects or removes this deletion. */
export const lockDeletion = (trx: Trx, deletionId: string) =>
  trx
    .selectFrom('node_deletions')
    .selectAll()
    .where('node_id', '=', deletionId)
    .where('restored_at', 'is', null)
    .forUpdate()
    .executeTakeFirst();

/**
 * Brings the rest of a deletion together: all that is still in `nodes` below
 * what was deleted. It can stop at any point and be run again.
 */
export const collectDeletion = async (deletionId: string): Promise<void> => {
  let isOutOfBody = true;
  try {
    await takeOutOfBody(deletionId);
  } catch (error) {
    // The rest does not wait for it. The scan comes back to this one.
    logger.warn(error, 'Could not take a deleted node out of a body');
    isOutOfBody = false;
  }
  // Level by level. Null looks below all of it once more, as another run can
  // have stopped halfway.
  let parents: string[] | null = [deletionId];
  let next: string[] = [];
  for (;;) {
    const result = await collectBelow(deletionId, parents, isOutOfBody);
    // It was restored, or is gone.
    if (!result) return;
    for (const node of result.held)
      eventBus.publish({
        type: 'node.deleted',
        nodeId: node.id,
        rootId: node.root_id,
        workspaceId: node.workspace_id,
      });
    next.push(...result.held.map((row) => row.id));
    if (result.found === BATCH_SIZE) continue;
    if (!parents && result.found === 0) return;
    parents = next.length > 0 ? next : null;
    next = [];
  }
};

const collectBelow = (
  deletionId: string,
  parents: string[] | null,
  isOutOfBody: boolean
) =>
  writeTrash(async (trx) => {
    const { rows: found } = await sql<{ id: string; root_id: string }>`
      SELECT nodes.id, nodes.root_id FROM nodes
      WHERE ${
        parents
          ? sql`nodes.parent_id = ${anyOf(parents)}`
          : hasParentIn(deletionId)
      }
      ORDER BY nodes.id LIMIT ${BATCH_SIZE}
    `.execute(trx);
    for (const rootId of [...new Set(found.map((row) => row.root_id))].sort())
      await waitForSpaceMoves(trx, rootId);
    if (!(await lockDeletion(trx, deletionId))) return null;
    if (found.length === 0) {
      if (!parents && isOutOfBody)
        await trx
          .updateTable('node_deletions')
          .set({ collected_at: new Date() })
          .where('node_id', '=', deletionId)
          .execute();
      return { found: 0, held: [] };
    }
    // Since they were looked up, all of it can have been restored and deleted
    // again, with something else inside.
    const { rows: inside } = await sql<{ id: string }>`
      SELECT nodes.id FROM nodes
      WHERE nodes.id = ${anyOf(found.map((row) => row.id))}
        AND ${hasParentIn(deletionId)}
    `.execute(trx);
    const held = await holdNodes(
      trx,
      deletionId,
      inside.map((row) => row.id)
    );
    return { found: inside.length, held };
  });

/** For a query on `nodes`: whether the parent is part of this deletion. */
export const hasParentIn = (deletionId: string) => sql<boolean>`
  nodes.parent_id IN (
    SELECT id FROM deleted_nodes WHERE deletion_id = ${deletionId})`;

/** Changes the body of a page or a row. Returns whether there was a change. */
const writeBody = async (
  trx: Trx,
  parent: SelectNode,
  userId: string,
  change: (blocks: Record<string, Block>) => boolean
): Promise<boolean> => {
  const schema = getNodeModel(parent.type).documentSchema;
  const document = await trx
    .selectFrom('documents')
    .select('revision')
    .where('id', '=', parent.id)
    .forUpdate()
    .executeTakeFirst();
  if (!schema || !document) return false;
  const updates = await trx
    .selectFrom('document_updates')
    .select('data')
    .where('document_id', '=', parent.id)
    .orderBy('revision')
    .execute();
  const ydoc = new YDoc(
    updates.map(({ data }) => data),
    parent.id
  );
  const content = cloneDeep(ydoc.getObject<DocumentContent>());
  content.blocks ??= {};
  if (!change(content.blocks)) return false;
  const update = ydoc.update(schema, content);
  if (!update) return false;
  await persistDocumentUpdate(
    trx,
    {
      documentId: parent.id,
      workspaceId: parent.workspace_id,
      userId,
      rootId: parent.root_id,
      expectedRevision: document.revision,
    },
    update,
    schema.parse(ydoc.getObject()) as DocumentContent
  );
  return true;
};

const publishBody = (parent: SelectNode) => {
  const place = { documentId: parent.id, workspaceId: parent.workspace_id };
  eventBus.publish({ type: 'document.updated', ...place });
  eventBus.publish({
    type: 'document.update.created',
    rootId: parent.root_id,
    ...place,
  });
};

const hasBody = (id: string) =>
  [IdType.Page, IdType.Record].includes(getIdType(id));

/** Removes the block of what was deleted, and remembers where it was. */
const takeOutOfBody = async (deletionId: string) => {
  const parent = await writeTrash(async (trx) => {
    const { parent_id: parentId } =
      (await trx
        .selectFrom('node_deletions')
        .select('parent_id')
        .where('node_id', '=', deletionId)
        .executeTakeFirst()) ?? {};
    if (!parentId || !hasBody(parentId)) return null;
    const readParent = () =>
      trx
        .selectFrom('nodes')
        .selectAll()
        .where('id', '=', parentId)
        .executeTakeFirst();
    const before = await readParent();
    if (!before) return null;
    await waitForSpaceMoves(trx, before.root_id);
    const deletion = await lockDeletion(trx, deletionId);
    const parent = await readParent();
    if (!deletion || !parent) return null;
    let block: Block | undefined;
    const isChanged = await writeBody(
      trx,
      parent,
      deletion.deleted_by,
      (blocks) => {
        block = blocks[deletionId];
        delete blocks[deletionId];
        return !!block;
      }
    );
    if (!isChanged) return null;
    await trx
      .updateTable('node_deletions')
      .set({ block: JSON.stringify(block) })
      .where('node_id', '=', deletionId)
      .execute();
    return parent;
  });
  if (parent) publishBody(parent);
};

/** Shows it in the body of its parent again, where it was. */
export const putInBody = async (
  trx: Trx,
  parent: SelectNode,
  block: Block,
  userId: string
) => {
  const isChanged = await writeBody(trx, parent, userId, (blocks) => {
    if (blocks[block.id]) return false;
    const isPlaced = block.parentId === parent.id || !!blocks[block.parentId];
    const last = Object.values(blocks)
      .filter((other) => other.parentId === parent.id)
      .map((other) => other.index)
      .sort()
      .at(-1);
    blocks[block.id] = isPlaced
      ? block
      : // What held it is gone, so it goes to the end.
        {
          ...block,
          parentId: parent.id,
          index: generateFractionalIndex(last, null),
        };
    return true;
  });
  return () => {
    if (isChanged) publishBody(parent);
  };
};

/**
 * Removes a member from what is in the trash, as from everything else, so that
 * restoring it later does not give them access again.
 */
export const clearTrashAccess = async (
  trx: Trx,
  {
    workspaceId,
    userId,
    actorUserId,
  }: { workspaceId: string; userId: string; actorUserId: string }
) => {
  await sql`
    UPDATE deleted_nodes SET page_shares = (
      SELECT jsonb_agg(share) FROM jsonb_array_elements(page_shares) share
      WHERE share->>'viewer_id' <> ${userId})
    WHERE workspace_id = ${workspaceId}
      AND page_shares @> ${JSON.stringify([{ viewer_id: userId }])}::jsonb
  `.execute(trx);
  const spaces = await trx
    .selectFrom('deleted_nodes')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where(
      sql<boolean>`coalesce(attributes->'collaborators', '{}') ? ${userId}`
    )
    .orderBy('id')
    .forUpdate()
    .execute();
  for (const space of spaces) {
    const updates = await fetchNodeUpdates(space.id, trx);
    const ydoc = new YDoc(updates.map(({ data }) => data));
    const attributes = ydoc.getObject<NodeAttributes>();
    if (!('collaborators' in attributes) || !attributes.collaborators) continue;
    const collaborators = { ...attributes.collaborators };
    delete collaborators[userId];
    const update = ydoc.update(getNodeModel(attributes.type).attributesSchema, {
      ...attributes,
      collaborators,
    });
    if (!update) continue;
    const { revision } = await trx
      .insertInto('node_updates')
      .values({
        id: generateId(IdType.Update),
        node_id: space.id,
        root_id: space.deletion_id,
        workspace_id: workspaceId,
        data: update,
        created_at: new Date(),
        created_by: actorUserId,
      })
      .returning('revision')
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('deleted_nodes')
      .set({ attributes: JSON.stringify(ydoc.getObject()), revision })
      .where('id', '=', space.id)
      .execute();
  }
};
