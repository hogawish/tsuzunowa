import { sql } from 'kysely';

import {
  AccountStatus,
  type SpaceAdminRecord,
  type SpaceAttributes,
  spaceAttributesSchema,
  UserStatus,
  WorkspaceStatus,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { setTransactionReason } from '@colanode/server/lib/change-actor';
import {
  fetchNodeUpdates,
  persistNodeUpdate,
  publishNodeUpdate,
} from '@colanode/server/lib/nodes';

type Place = { workspaceId: string; spaceId: string };

/**
 * Makes a workspace owner administrator of a space that they may not be able
 * to open. The access and its entry in the history, with the reason, are
 * written together or not at all.
 */
export const becomeSpaceAdmin = async (
  { workspaceId, spaceId }: Place,
  userId: string,
  reason: string
): Promise<'done' | 'already' | 'missing' | 'forbidden'> => {
  const result = await database.transaction().execute(async (tx) => {
    // Their role may have changed since the request was let in. Hold it.
    const owner = await tx
      .selectFrom('users')
      .innerJoin('accounts', 'accounts.id', 'users.account_id')
      .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
      .select('users.id')
      .where('users.id', '=', userId)
      .where('users.workspace_id', '=', workspaceId)
      .where('users.role', '=', 'owner')
      .where('users.status', '=', UserStatus.Active)
      .where('accounts.status', '=', AccountStatus.Active)
      .where('workspaces.status', '=', WorkspaceStatus.Active)
      .forShare(['users', 'accounts'])
      .executeTakeFirst();
    if (!owner) return 'forbidden';

    const space = await tx
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', spaceId)
      .where('workspace_id', '=', workspaceId)
      .where('type', '=', 'space')
      .where('parent_id', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!space) return 'missing';

    const updates = await fetchNodeUpdates(spaceId, tx);
    const ydoc = new YDoc(updates.map(({ data }) => data));
    const attributes = ydoc.getObject<SpaceAttributes>();
    if (attributes.collaborators[userId] === 'admin') return 'already';
    const update = ydoc.update(spaceAttributesSchema, {
      ...attributes,
      collaborators: { ...attributes.collaborators, [userId]: 'admin' },
    });
    if (!update) throw new Error('The space did not change.');

    await setTransactionReason(tx, reason);
    const updated = await persistNodeUpdate(
      tx,
      space,
      userId,
      ydoc.getObject<SpaceAttributes>(),
      update
    );
    // No access without its entry, even if the triggers are switched off.
    await tx
      .selectFrom('access_history')
      .select('sequence')
      .where('workspace_id', '=', workspaceId)
      .where('kind', '=', 'space_access')
      .where('target_id', '=', spaceId)
      .where('subject_id', '=', userId)
      .where('reason', '=', reason)
      .where('occurred_at', '>=', sql<Date>`now()`)
      .executeTakeFirstOrThrow(
        () => new Error('The change was not recorded in the access history.')
      );
    return updated;
  });
  if (typeof result === 'string') return result;
  publishNodeUpdate(result);
  return 'done';
};

export const spaceAdminRecordLimit = 100;

/**
 * Owners who made themselves administrator of this space, and what happened to
 * their access since. Only for those who may read the reasons.
 */
export const readSpaceAdminRecords = async ({
  workspaceId,
  spaceId,
}: Place): Promise<SpaceAdminRecord[]> => {
  const rows = await database
    .with('first', (db) =>
      db
        .selectFrom('access_history')
        .select((eb) => ['subject_id', eb.fn.min('sequence').as('sequence')])
        .where('workspace_id', '=', workspaceId)
        .where('kind', '=', 'space_access')
        .where('target_id', '=', spaceId)
        .where('reason', 'is not', null)
        .groupBy('subject_id')
    )
    .selectFrom('access_history as h')
    .innerJoin('first', (join) =>
      join
        .onRef('first.subject_id', '=', 'h.subject_id')
        .onRef('first.sequence', '<=', 'h.sequence')
    )
    .leftJoin('accounts as subject', 'subject.id', 'h.subject_account_id')
    .leftJoin('accounts as actor', 'actor.id', 'h.actor_account_id')
    .select([
      'h.sequence',
      'h.occurred_at',
      'h.subject_id',
      'h.before',
      'h.after',
      'h.reason',
      'subject.name as subject_name',
      'actor.name as actor_name',
    ])
    .where('h.workspace_id', '=', workspaceId)
    .where('h.kind', '=', 'space_access')
    .where('h.target_id', '=', spaceId)
    .orderBy('h.sequence', 'desc')
    .limit(spaceAdminRecordLimit)
    .execute();
  const role = (state: Record<string, unknown> | null) =>
    typeof state?.role === 'string' ? state.role : null;
  return rows.map((row) => ({
    id: row.sequence,
    occurredAt: row.occurred_at.toISOString(),
    person: row.subject_name ?? row.subject_id!,
    changedBy: row.actor_name,
    before: role(row.before),
    after: role(row.after),
    reason: row.reason,
  }));
};
