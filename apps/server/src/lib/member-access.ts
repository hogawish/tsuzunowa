import { sql, type Kysely, type Transaction } from 'kysely';

import {
  AccountStatus,
  spaceAttributesSchema,
  UserStatus,
} from '@colanode/core';
import type { SpaceAttributes } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import {
  fetchNodeUpdates,
  persistNodeUpdate,
  publishNodeUpdate,
} from '@colanode/server/lib/nodes';

type Tx = Transaction<DatabaseSchema>;
type Member = { workspaceId: string; userId: string };

const listedOn = (userId: string) =>
  sql<boolean>`coalesce(attributes->'collaborators', '{}'::jsonb) ? ${userId}`;

/** What a removed member would get back together with their old access. */
export const readPreviousAccess = async (
  db: Kysely<DatabaseSchema>,
  { workspaceId, userId }: Member
) => {
  const spaces = await db
    .selectFrom('nodes')
    .select('attributes')
    .where('workspace_id', '=', workspaceId)
    .where('type', '=', 'space')
    .where(listedOn(userId))
    .execute();
  const collaborators = spaces.map(
    (space) => (space.attributes as SpaceAttributes).collaborators
  );
  const managers = new Set(
    (
      await db
        .selectFrom('users')
        .innerJoin('accounts', 'accounts.id', 'users.account_id')
        .select('users.id')
        .where('users.workspace_id', '=', workspaceId)
        .where('users.id', '!=', userId)
        .where('users.status', '=', UserStatus.Active)
        .where('users.role', '!=', 'none')
        .where('accounts.status', '=', AccountStatus.Active)
        .execute()
    ).map((user) => user.id)
  );
  const pages = await db
    .selectFrom('page_shares')
    .innerJoin('nodes', 'nodes.id', 'page_shares.page_id')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('page_shares.viewer_id', '=', userId)
    .where('nodes.workspace_id', '=', workspaceId)
    .executeTakeFirstOrThrow();
  const groups = await db
    .selectFrom('workspace_group_members')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('workspace_id', '=', workspaceId)
    .where('user_id', '=', userId)
    .executeTakeFirstOrThrow();
  return {
    spaces: spaces.length,
    spacesWithoutOtherAdmin: collaborators.filter(
      (roles) =>
        roles[userId] === 'admin' &&
        !Object.entries(roles).some(
          ([id, role]) => role === 'admin' && managers.has(id)
        )
    ).length,
    pages: Number(pages.count),
    groups: Number(groups.count),
  };
};

/**
 * Removes the Spaces, shared pages, groups and unanswered invitations a member
 * had before they were removed, so that they come back without them. Call it
 * while the member's row is locked, and publish the result after the commit.
 * Direct chats stay: they belong to the two people in them.
 */
export const clearMemberAccess = async (
  tx: Tx,
  { workspaceId, userId, actorUserId }: Member & { actorUserId: string }
) => {
  const spaces = await tx
    .selectFrom('nodes')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('type', '=', 'space')
    .where(listedOn(userId))
    .orderBy('id')
    .forUpdate()
    .execute();
  const updated: Awaited<ReturnType<typeof persistNodeUpdate>>[] = [];
  for (const space of spaces) {
    const updates = await fetchNodeUpdates(space.id, tx);
    const ydoc = new YDoc(updates.map(({ data }) => data));
    const attributes = ydoc.getObject<SpaceAttributes>();
    const collaborators = { ...attributes.collaborators };
    delete collaborators[userId];
    const update = ydoc.update(spaceAttributesSchema, {
      ...attributes,
      collaborators,
    });
    if (update)
      updated.push(
        await persistNodeUpdate(
          tx,
          space,
          actorUserId,
          ydoc.getObject<SpaceAttributes>(),
          update
        )
      );
  }

  await tx
    .deleteFrom('page_shares')
    .where('viewer_id', '=', userId)
    .where('page_id', 'in', (eb) =>
      eb
        .selectFrom('nodes')
        .select('id')
        .where('workspace_id', '=', workspaceId)
    )
    .execute();
  await tx
    .deleteFrom('workspace_group_members')
    .where('workspace_id', '=', workspaceId)
    .where('user_id', '=', userId)
    .execute();
  // What the groups gave them in the list of Spaces to sync.
  const now = new Date();
  await tx
    .updateTable('collaborations')
    .set({
      group_role: null,
      deleted_at: now,
      deleted_by: actorUserId,
      updated_at: now,
      updated_by: actorUserId,
    })
    .where('workspace_id', '=', workspaceId)
    .where('collaborator_id', '=', userId)
    .where('deleted_at', 'is', null)
    .where('node_id', 'in', (eb) =>
      eb
        .selectFrom('nodes')
        .select('id')
        .where('workspace_id', '=', workspaceId)
        .where('type', '=', 'space')
    )
    .execute();

  const { email } = await tx
    .selectFrom('users')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .select('accounts.email')
    .where('users.id', '=', userId)
    .executeTakeFirstOrThrow();
  await tx
    .deleteFrom('page_invitations')
    .where(sql<string>`lower(email)`, '=', email.toLowerCase())
    .where('page_id', 'in', (eb) =>
      eb
        .selectFrom('nodes')
        .select('id')
        .where('workspace_id', '=', workspaceId)
    )
    .execute();
  await tx
    .deleteFrom('space_invitations')
    .where(sql<string>`lower(email)`, '=', email.toLowerCase())
    .where('space_id', 'in', (eb) =>
      eb
        .selectFrom('nodes')
        .select('id')
        .where('workspace_id', '=', workspaceId)
    )
    .execute();
  return updated;
};

/** The same for a member added back with a management key. */
export const clearMemberAccessAsManager = async (
  tx: Tx,
  member: Member,
  managerAccountId: string
) => {
  const manager = await tx
    .selectFrom('users')
    .select('id')
    .where('workspace_id', '=', member.workspaceId)
    .where('account_id', '=', managerAccountId)
    .executeTakeFirst();
  // A server operator may not be a member of the Workspace.
  return clearMemberAccess(tx, {
    ...member,
    actorUserId: manager?.id ?? member.userId,
  });
};

export const publishClearedAccess = (
  updated: Awaited<ReturnType<typeof clearMemberAccess>>
) => {
  for (const update of updated) publishNodeUpdate(update);
};
