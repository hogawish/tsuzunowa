import { sql } from 'kysely';
import ms from 'ms';

import {
  type DeletedNode,
  type DeletedNodeList,
  type DeletedNodeListInput,
  extractNodeRole,
  hasNodeRole,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { SelectNodeDeletion } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import {
  findPlace,
  getTrashName,
  readTrashedNode,
  type TrashedNode,
} from '@colanode/server/lib/deleted-node-access';
import { anyOf } from '@colanode/server/lib/deleted-nodes';
import { mapNode } from '@colanode/server/lib/nodes';
import {
  NotionRepairError,
  readRepairUser,
  repairUnavailable,
  type RepairContext,
} from '@colanode/server/lib/notion-repair-context';
import type { AccountContext } from '@colanode/server/types/api';

const PAGE_SIZE = 50;

type Shown = TrashedNode & {
  place: Awaited<ReturnType<typeof findPlace>>;
};

/** Null for whoever cannot restore it, whatever the reason is. */
const show = async (
  ctx: RepairContext,
  deletion: SelectNodeDeletion | undefined
): Promise<Shown | null> => {
  try {
    const trashed = await readTrashedNode(ctx, deletion);
    return { ...trashed, place: await findPlace(ctx, trashed) };
  } catch (error) {
    if (error instanceof NotionRepairError) return null;
    throw error;
  }
};

const describe = async (
  { trx }: RepairContext,
  shown: Shown[]
): Promise<DeletedNode[]> => {
  const counts = await trx
    .selectFrom('deleted_nodes')
    .select(['deletion_id', (eb) => eb.fn.countAll<string>().as('count')])
    .where(
      'deletion_id',
      '=',
      anyOf(shown.map(({ deletion }) => deletion.node_id))
    )
    .whereRef('id', '!=', 'deletion_id')
    // A view is part of its database to whoever reads the number.
    .where(sql<string>`attributes->>'type'`, '!=', 'database_view')
    .groupBy('deletion_id')
    .execute();
  const countOf = new Map(
    counts.map((row) => [row.deletion_id, Number(row.count)])
  );
  return shown.map(
    ({ deletion, held, canDeleteForever, spaceName, place }) => ({
      id: deletion.node_id,
      type: held.attributes.type,
      name: getTrashName(held),
      deletedAt: deletion.deleted_at.toISOString(),
      deletedBy: deletion.deleted_by,
      expiresAt: new Date(
        deletion.deleted_at.getTime() + ms('1 day') * config.trash.days
      ).toISOString(),
      itemCount: countOf.get(deletion.node_id) ?? 0,
      canDeleteForever,
      spaceName,
      parent:
        spaceName !== null && place?.isFormer
          ? { id: place.parent.id, name: getTrashName(place.parent) }
          : null,
    })
  );
};

const readAs = <Result>(
  workspaceId: string,
  account: AccountContext,
  read: (ctx: RepairContext) => Promise<Result>
) =>
  database
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const user = await readRepairUser(trx, workspaceId, account, false);
      if (!user) throw repairUnavailable();
      return read({ trx, user, lock: false });
    });

/** What a node was deleted with, which can be something above it. */
export const readDeletedNode = (
  workspaceId: string,
  account: AccountContext,
  nodeId: string
): Promise<DeletedNode> =>
  readAs(workspaceId, account, async (ctx) => {
    const deletion = await ctx.trx
      .selectFrom('node_deletions')
      .selectAll()
      .where((eb) =>
        eb(
          'node_id',
          '=',
          eb.fn.coalesce(
            eb
              .selectFrom('deleted_nodes')
              .select('deletion_id')
              .where('id', '=', nodeId),
            eb.val(nodeId)
          )
        )
      )
      .executeTakeFirst();
    const shown = await show(ctx, deletion);
    if (!shown) throw repairUnavailable();
    return (await describe(ctx, [shown]))[0]!;
  });

/**
 * Leaves out most of what the person cannot restore, so that a page of the
 * list does not go through all of it. Each one is still checked by itself.
 */
const mayRestore = async ({ trx, user }: RepairContext) => {
  const spaces = await trx
    .selectFrom('nodes')
    .selectAll()
    .where('workspace_id', '=', user.workspaceId)
    .where('type', '=', 'space')
    .where((eb) =>
      eb.or([
        eb('id', '=', anyOf(Object.keys(user.groupRoles))),
        sql<boolean>`attributes->'collaborators' ? ${user.id}`,
      ])
    )
    .execute();
  const edited = spaces
    .filter((space) => {
      const role = extractNodeRole(mapNode(space), user.id, user.groupRoles);
      return !!role && hasNodeRole(role, 'editor');
    })
    .map((space) => space.id);
  return sql<boolean>`(
    d.root_id = ${anyOf(edited)}
    OR held.created_by = ${user.id}
    OR held.attributes->'collaborators' ? ${user.id}
    OR (d.ancestor_ids || d.node_id) && ARRAY(
      SELECT page_id FROM page_shares WHERE viewer_id = ${user.id}
      UNION ALL
      SELECT target_id FROM workspace_group_grants grants
      JOIN mine ON mine.group_id = grants.group_id
      WHERE grants.workspace_id = ${user.workspaceId}
      UNION ALL
      SELECT id FROM deleted_nodes
      WHERE workspace_id = ${user.workspaceId} AND (
        page_shares @> ${JSON.stringify([{ viewer_id: user.id }])}::jsonb
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(group_grants) kept
          JOIN mine ON mine.group_id = kept->>'group_id'
        )
      )
    )
  )`;
};

/** What the person can restore, in all Spaces. */
export const listDeletedNodes = (
  workspaceId: string,
  account: AccountContext,
  { search, cursor }: DeletedNodeListInput
): Promise<DeletedNodeList> =>
  readAs(workspaceId, account, async (ctx) => {
    const { trx, user } = ctx;
    const isAllowed = await mayRestore(ctx);
    // Taken literally, whatever it contains.
    const pattern = search && `%${search.replace(/[\\%_]/g, '\\$&')}%`;
    const items: Shown[] = [];
    let after = cursor;
    let nextCursor: DeletedNodeList['nextCursor'] = null;
    for (;;) {
      const { rows } = await sql<SelectNodeDeletion & { at: string }>`
        WITH mine AS (
          SELECT group_id FROM workspace_group_members
          WHERE workspace_id = ${workspaceId} AND user_id = ${user.id}
        )
        SELECT d.*,
          to_char(d.deleted_at AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
        FROM node_deletions d JOIN deleted_nodes held ON held.id = d.node_id
        WHERE d.workspace_id = ${workspaceId}
          AND d.restored_at IS NULL AND d.purging_at IS NULL
          AND ${isAllowed}
          ${pattern ? sql`AND held.attributes->>'name' ILIKE ${pattern}` : sql``}
          ${
            after
              ? sql`AND (d.deleted_at, d.node_id)
                  < (${after.deletedAt}::timestamptz, ${after.id})`
              : sql``
          }
        ORDER BY d.deleted_at DESC, d.node_id DESC LIMIT ${PAGE_SIZE}
      `.execute(trx);
      for (const row of rows) {
        const shown = await show(ctx, row);
        if (!shown) continue;
        if (items.length === PAGE_SIZE)
          return { items: await describe(ctx, items), nextCursor };
        items.push(shown);
        nextCursor = { deletedAt: row.at, id: row.node_id };
      }
      if (rows.length < PAGE_SIZE)
        return { items: await describe(ctx, items), nextCursor: null };
      const last = rows.at(-1)!;
      after = { deletedAt: last.at, id: last.node_id };
    }
  });
