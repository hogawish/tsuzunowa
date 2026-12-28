import { sql } from 'kysely';

import {
  archivableTypes,
  getIdType,
  IdType,
  type NodeArchiveInput,
  type NodeArchivePreview,
  type NodeArchiveResult,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { eventBus } from '@colanode/server/lib/event-bus';
import { renewHistory } from '@colanode/server/lib/node-history';
import {
  readRepairNode,
  readRepairUser,
  repairConflict,
  repairUnavailable,
  type RepairContext,
} from '@colanode/server/lib/notion-repair-context';
import {
  managesSpace,
  readSubtree,
} from '@colanode/server/lib/notion-repair-parent';
import type { AccountContext } from '@colanode/server/types/api';
import type { Event } from '@colanode/server/types/events';

const readTarget = async (ctx: RepairContext, nodeId: string) => {
  const target = await readRepairNode(ctx, nodeId);
  if (
    !managesSpace(ctx.user, target.nodes) ||
    !archivableTypes.some((type) => type === target.node.type)
  )
    throw repairUnavailable();
  return target;
};

export const previewNodeArchive = async (
  workspaceId: string,
  account: AccountContext,
  nodeId: string
): Promise<NodeArchivePreview> =>
  database
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const user = await readRepairUser(trx, workspaceId, account, false);
      if (!user) throw repairUnavailable();
      const ctx = { trx, user, lock: false };
      await readTarget(ctx, nodeId);
      const inside = (await readSubtree(ctx, nodeId)).filter(
        // A view is part of its database to whoever reads the number.
        (id) => id !== nodeId && getIdType(id) !== IdType.DatabaseView
      );
      return { itemCount: inside.length };
    });

const isBusy = (error: unknown) =>
  error instanceof Error &&
  'code' in error &&
  (error.code === '40001' || error.code === '40P01');

/**
 * Takes a branch out of everyone's sync, or puts it back. Nothing in it is
 * changed, and who may read it stays the same.
 */
export const applyNodeArchive = async (
  workspaceId: string,
  account: AccountContext,
  { nodeId, archived }: NodeArchiveInput
): Promise<NodeArchiveResult> => {
  for (let attempt = 1; ; attempt++) {
    try {
      const events = await database
        .transaction()
        // What is read after the lock has to include what it waited for.
        .setIsolationLevel('read committed')
        .execute((trx) =>
          writeArchive(trx, workspaceId, account, nodeId, archived)
        );
      for (const event of events) eventBus.publish(event);
      return { status: events.length > 0 ? 'applied' : 'unchanged' };
    } catch (error) {
      if (!isBusy(error)) throw error;
      if (attempt === 3)
        throw repairConflict('The Space is busy. Try again in a moment.');
    }
  }
};

const writeArchive = async (
  trx: RepairContext['trx'],
  workspaceId: string,
  account: AccountContext,
  nodeId: string,
  archived: boolean
): Promise<Event[]> => {
  const user = await readRepairUser(trx, workspaceId, account, true);
  if (!user) throw repairUnavailable();
  const row = await trx
    .selectFrom('nodes')
    .select('root_id')
    .where('id', '=', nodeId)
    .where('workspace_id', '=', workspaceId)
    .executeTakeFirst();
  if (!row) throw repairUnavailable();
  // Stops every write in the Space until this is done, as a move does.
  await trx
    .updateTable('node_paths')
    .set({ level: 0 })
    .where('workspace_id', '=', workspaceId)
    .where('ancestor_id', '=', row.root_id)
    .where('descendant_id', '=', row.root_id)
    .execute();
  const ctx = { trx, user, lock: true };
  const target = await readTarget(ctx, nodeId);
  const rootId = target.row.root_id;
  if (rootId !== row.root_id)
    throw repairConflict('This was moved in the meantime. Try again.');

  const current = await trx
    .selectFrom('node_archives')
    .select('archived_at')
    .where('node_id', '=', nodeId)
    .executeTakeFirst();
  if (!!current?.archived_at === archived) return [];

  const archivedAt = archived ? new Date() : null;
  const revision = sql<string>`nextval('node_archives_revision_sequence')`;
  await trx
    .insertInto('node_archives')
    .values({
      node_id: nodeId,
      workspace_id: workspaceId,
      archived_at: archivedAt,
      archived_by: user.id,
    })
    .onConflict((conflict) =>
      conflict.column('node_id').doUpdateSet({
        revision,
        archived_at: archivedAt,
        archived_by: user.id,
      })
    )
    .execute();

  const place = { rootId, workspaceId };
  const event: Event = { type: 'node.archived', nodeId, ...place };
  if (archived) return [event];

  // Devices have read past all of it, or never had it.
  const ids = (await readSubtree(ctx, nodeId)).filter((id) => id !== nodeId);
  await renewHistory(trx, ids, rootId);
  return [
    event,
    { type: 'node.updated', nodeId, ...place },
    { type: 'document.update.created', documentId: nodeId, ...place },
  ];
};
