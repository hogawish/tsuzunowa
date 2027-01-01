import { sql, type Kysely, type Transaction } from 'kysely';

import {
  extractNodeRole,
  type GroupRole,
  type GroupRoles,
  type Node,
  type NodeRole,
  type NodeAttributes,
  UserStatus,
  WorkspaceStatus,
  openWorkspaceStatuses,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { eventBus } from '@colanode/server/lib/event-bus';

export const strongestRole = (
  a: NodeRole | null | undefined,
  b: NodeRole | null | undefined
): NodeRole | null => {
  const rank = { viewer: 1, collaborator: 2, editor: 3, admin: 4 };
  return !a ? (b ?? null) : !b ? a : rank[a] >= rank[b] ? a : b;
};

// Authoritative grants, never the possibly delayed collaboration projection.
export const getUserGroupGrants = async (
  workspaceId: string,
  userId: string,
  db: Kysely<DatabaseSchema> = database,
  lock = false
) => {
  const grants = db
    .selectFrom('workspace_group_grants as grant')
    .innerJoin('workspace_group_members as member', (join) =>
      join
        .onRef('member.group_id', '=', 'grant.group_id')
        .onRef('member.workspace_id', '=', 'grant.workspace_id')
    )
    .innerJoin('workspace_groups as group', (join) =>
      join
        .onRef('group.id', '=', 'grant.group_id')
        .onRef('group.workspace_id', '=', 'grant.workspace_id')
    )
    .innerJoin('users as user', (join) =>
      join
        .onRef('user.id', '=', 'member.user_id')
        .onRef('user.workspace_id', '=', 'member.workspace_id')
    )
    .innerJoin('workspaces as workspace', 'workspace.id', 'grant.workspace_id')
    .innerJoin('nodes as target', (join) =>
      join
        .onRef('target.id', '=', 'grant.target_id')
        .onRef('target.workspace_id', '=', 'grant.workspace_id')
    )
    .select([
      'grant.target_id',
      'grant.role',
      'grant.include_folder_descendants',
      'grant.include_everything',
      'grant.group_id',
      'group.name',
      'target.type',
    ])
    .where('grant.workspace_id', '=', workspaceId)
    .where('member.user_id', '=', userId)
    .where('user.status', '=', UserStatus.Active)
    .where('user.role', '!=', 'none')
    .where('workspace.status', '=', WorkspaceStatus.Active);
  return (
    lock ? grants.forShare(['grant', 'member', 'group']) : grants
  ).execute();
};

export const getUserSpaceGroupRoles = async (
  workspaceId: string,
  userId: string,
  db: Kysely<DatabaseSchema> = database,
  lock = false
): Promise<GroupRoles> => {
  const grants = await getUserGroupGrants(workspaceId, userId, db, lock);
  const roles: GroupRoles = {};
  for (const grant of grants)
    if (grant.type === 'space') {
      roles[grant.target_id] = strongestRole(
        roles[grant.target_id],
        grant.role
      ) as GroupRole;
    }
  return roles;
};

/** A page given with everything below it, to a person or one of their groups. */
export type ReachingGrant = {
  page_id: string;
  role: GroupRole;
  groupId?: string;
  name?: string;
};

/**
 * What this person holds in the workspace: roles on spaces through groups, and
 * the pages that were given with everything below them.
 *
 * Such a page counts only for people who can see its space. For anybody else
 * the same share keeps the reach it has without `include_everything`.
 */
export const readUserGrants = async (
  workspaceId: string,
  userId: string,
  db: Kysely<DatabaseSchema> = database,
  lock = false,
  partialRootId?: string
): Promise<{ spaceRoles: GroupRoles; pages: ReachingGrant[] }> => {
  const grants = await getUserGroupGrants(workspaceId, userId, db, lock);
  const spaceRoles: GroupRoles = {};
  for (const grant of grants)
    if (grant.type === 'space')
      spaceRoles[grant.target_id] = strongestRole(
        spaceRoles[grant.target_id],
        grant.role
      ) as GroupRole;

  let shares = db
    .selectFrom('page_shares as share')
    .innerJoin('users as user', 'user.id', 'share.viewer_id')
    .innerJoin('workspaces as workspace', 'workspace.id', 'user.workspace_id')
    .select(['share.page_id', 'share.role'])
    .where('share.viewer_id', '=', userId)
    .where('user.workspace_id', '=', workspaceId)
    .where('user.status', '=', UserStatus.Active)
    .where('user.role', '!=', 'none')
    .where('workspace.status', '=', WorkspaceStatus.Active);

  // Only explicitly scoped endpoints opt in. Ordinary mutation contexts do
  // not acquire the additional page roles.
  let confirmedGroupPages: Set<string> | undefined;
  if (partialRootId) {
    shares = shares.where('share.partial_sync_root_id', '=', partialRootId);
    const groupIds = [
      ...new Set(
        grants
          .filter(({ type }) => type === 'page')
          .map(({ group_id }) => group_id)
      ),
    ];
    const query = db
      .selectFrom('group_partial_sync_consents')
      .select(['group_id', 'page_id'])
      .where('group_id', 'in', groupIds)
      .where('root_id', '=', partialRootId);
    const confirmations = groupIds.length
      ? await (lock ? query.forShare() : query).execute()
      : [];
    confirmedGroupPages = new Set(
      confirmations.map(({ group_id, page_id }) => `${group_id}/${page_id}`)
    );
  } else {
    shares = shares.where('share.include_everything', '=', true);
  }
  const reaching: ReachingGrant[] = [
    ...(await (lock ? shares.forShare(['share']) : shares).execute()),
    ...grants
      .filter(
        (grant) =>
          grant.type === 'page' &&
          (confirmedGroupPages?.has(`${grant.group_id}/${grant.target_id}`) ??
            grant.include_everything)
      )
      .map(({ target_id, role, group_id, name }) => ({
        page_id: target_id,
        role,
        groupId: group_id,
        name,
      })),
  ];
  if (partialRootId || !reaching.length) return { spaceRoles, pages: reaching };

  const spaces = await db
    .selectFrom('nodes as page')
    .innerJoin('nodes as space', (join) =>
      join
        .onRef('space.id', '=', 'page.root_id')
        .onRef('space.workspace_id', '=', 'page.workspace_id')
    )
    .select(['page.id', 'space.id as space_id', 'space.attributes'])
    .where('page.id', 'in', [...new Set(reaching.map((it) => it.page_id))])
    .where('page.workspace_id', '=', workspaceId)
    .where('page.type', '=', 'page')
    .where('space.type', '=', 'space')
    .execute();
  const seen = new Set(
    spaces
      .filter(({ space_id, attributes }) =>
        extractNodeRole(
          { ...attributes, id: space_id } as Node,
          userId,
          spaceRoles
        )
      )
      .map(({ id }) => id)
  );
  return { spaceRoles, pages: reaching.filter((it) => seen.has(it.page_id)) };
};

/** The strongest role on each page that was given with everything below it. */
export const getPageRoles = (pages: readonly ReachingGrant[]): GroupRoles => {
  const roles: GroupRoles = {};
  for (const { page_id, role } of pages)
    roles[page_id] = strongestRole(roles[page_id], role) as GroupRole;
  return roles;
};

/**
 * The roles of this person, by the space or page from which they reach down.
 * `extractNodeRole` applies them to everything below, whatever lies between,
 * so there is one answer for pages, folders, databases and rows.
 *
 * This is the one place that decides what somebody may do somewhere:
 *
 *   const roles = await getUserGrantRoles(workspaceId, userId, db);
 *   const role = extractNodeRole(pathFromSpaceToNode, userId, roles);
 *
 * Null means none from here. Shares without `include_everything` still open
 * single pages to read, which `readPageAccess` answers. The path has to be
 * whole, as from `fetchNodeTree`. Read the roles once for many nodes, and again right
 * before sending: they are not kept anywhere, so they are never out of date.
 *
 * Agent keys and imports ask `getUserSpaceGroupRoles` instead: a page given to
 * a person is not given to what works in their name.
 */
export const getUserGrantRoles = async (
  workspaceId: string,
  userId: string,
  db: Kysely<DatabaseSchema> = database,
  lock = false,
  partialRootId?: string
): Promise<GroupRoles> => {
  const { spaceRoles, pages } = await readUserGrants(
    workspaceId,
    userId,
    db,
    lock,
    partialRootId
  );
  return { ...spaceRoles, ...getPageRoles(pages) };
};

export const getGroupPageGrants = async (
  workspaceId: string,
  userId: string,
  pageIds: string[]
) => {
  if (!pageIds.length) return [];
  return (await getUserGroupGrants(workspaceId, userId))
    .filter(
      (grant) => grant.type === 'page' && pageIds.includes(grant.target_id)
    )
    .map((grant) => ({
      page_id: grant.target_id,
      role: grant.role,
      include_folder_descendants: grant.include_folder_descendants,
      include_everything: grant.include_everything,
      groupId: grant.group_id,
      name: grant.name,
    }));
};

export const getRootSyncAccess = async (
  workspaceId: string,
  userId: string,
  rootId: string,
  db: Kysely<DatabaseSchema> = database
) => {
  const member = await db
    .selectFrom('users')
    .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
    .select('users.id')
    .where('users.id', '=', userId)
    .where('users.workspace_id', '=', workspaceId)
    .where('users.status', '=', UserStatus.Active)
    .where('users.role', '!=', 'none')
    .where('workspaces.status', 'in', openWorkspaceStatuses)
    .executeTakeFirst();
  if (!member) return false;
  const root = await db
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', rootId)
    .where('workspace_id', '=', workspaceId)
    .where(
      chatPolicyAllowsNode(sql.ref('nodes.id'), sql.ref('nodes.workspace_id'))
    )
    .executeTakeFirst();
  if (!root) return false;
  if (root.type === 'space') {
    const role = extractNodeRole(
      { ...root.attributes, id: root.id } as Node,
      userId,
      await getUserSpaceGroupRoles(workspaceId, userId, db)
    );
    return role !== null && root.id;
  }
  const collaboration = await db
    .selectFrom('collaborations')
    .select('node_id')
    .where('workspace_id', '=', workspaceId)
    .where('collaborator_id', '=', userId)
    .where('node_id', '=', rootId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return !!collaboration;
};

export const canSyncRoot = async (
  workspaceId: string,
  userId: string,
  rootId: string,
  db: Kysely<DatabaseSchema> = database
) => !!(await getRootSyncAccess(workspaceId, userId, rootId, db));

// Check each recipient against the scoped document and its current root in
// one database snapshot. Return only matching recipient IDs.
const findDocumentSyncReaders = (
  workspaceId: string,
  rootId: string,
  documentId: string,
  userIds: string[]
) =>
  database
    .selectFrom('nodes as document')
    .innerJoin('nodes as root', (join) =>
      join
        .onRef('root.id', '=', 'document.root_id')
        .onRef('root.workspace_id', '=', 'document.workspace_id')
    )
    .innerJoin('users as user', 'user.workspace_id', 'document.workspace_id')
    .innerJoin(
      'workspaces as workspace',
      'workspace.id',
      'document.workspace_id'
    )
    .select(['user.id', 'root.id as root_id', 'root.type as root_type'])
    .where((eb) =>
      eb
        .case()
        .when('root.type', '=', 'space')
        .then(
          eb.or([
            sql<boolean>`coalesce(
              (${eb.ref('root.attributes')} -> 'collaborators' ->> ${eb.ref('user.id')})
              in ('admin', 'editor', 'collaborator', 'viewer'), false)`,
            eb.exists(
              eb
                .selectFrom('workspace_group_grants as grant')
                .innerJoin('workspace_group_members as member', (join) =>
                  join
                    .onRef('member.group_id', '=', 'grant.group_id')
                    .onRef('member.workspace_id', '=', 'grant.workspace_id')
                )
                .innerJoin('workspace_groups as group', (join) =>
                  join
                    .onRef('group.id', '=', 'grant.group_id')
                    .onRef('group.workspace_id', '=', 'grant.workspace_id')
                )
                .select('grant.target_id')
                .whereRef('grant.target_id', '=', 'root.id')
                .whereRef('grant.workspace_id', '=', 'workspace.id')
                .whereRef('member.user_id', '=', 'user.id')
            ),
          ])
        )
        .else(
          eb.exists(
            eb
              .selectFrom('collaborations as collaboration')
              .select('collaboration.node_id')
              .whereRef('collaboration.node_id', '=', 'root.id')
              .whereRef('collaboration.workspace_id', '=', 'workspace.id')
              .whereRef('collaboration.collaborator_id', '=', 'user.id')
              .where('collaboration.deleted_at', 'is', null)
          )
        )
        .end()
    )
    .where('document.id', '=', documentId)
    .where('document.workspace_id', '=', workspaceId)
    .where(chatPolicyAllowsNode(sql.ref('document.id'), workspaceId))
    .where('root.id', '=', rootId)
    .where('user.id', 'in', userIds)
    .where('user.status', '=', UserStatus.Active)
    .where('user.role', '!=', 'none')
    .where('workspace.status', 'in', openWorkspaceStatuses)
    .execute();

const SYNC_READERS_AT_ONCE = 128;

type DocumentSyncCheck = {
  userId: string;
  resolve: (access: boolean | string) => void;
  reject: (error: unknown) => void;
};

/**
 * Who of these users may read a document, or a root when `nodeId` is one. The
 * value is what `getRootSyncAccess` says. The others are left out.
 */
export const findSyncReaders = async (
  workspaceId: string,
  rootId: string,
  nodeId: string,
  userIds: string[]
): Promise<Map<string, true | string>> => {
  const unique = [...new Set(userIds)];
  const allowed = new Map<string, true | string>();
  for (let start = 0; start < unique.length; start += SYNC_READERS_AT_ONCE)
    for (const reader of await findDocumentSyncReaders(
      workspaceId,
      rootId,
      nodeId,
      unique.slice(start, start + SYNC_READERS_AT_ONCE)
    ))
      allowed.set(
        reader.id,
        reader.root_type === 'space' ? reader.root_id : true
      );
  return allowed;
};

const documentSyncChecks = new Map<string, DocumentSyncCheck[]>();
const DOCUMENT_SYNC_BATCH_SIZE = 128;

export const getDocumentSyncAccess = (
  workspaceId: string,
  userId: string,
  rootId: string,
  documentId: string
): Promise<boolean | string> => {
  const key = JSON.stringify([workspaceId, rootId, documentId]);
  return new Promise((resolve, reject) => {
    const checks = documentSyncChecks.get(key);
    if (checks) {
      checks.push({ userId, resolve, reject });
      return;
    }

    const batch = [{ userId, resolve, reject }];
    documentSyncChecks.set(key, batch);
    // Only coalesce checks queued before this query starts. In particular,
    // the send-time check must not join a query started before the read.
    setImmediate(() => {
      documentSyncChecks.delete(key);
      for (
        let start = 0;
        start < batch.length;
        start += DOCUMENT_SYNC_BATCH_SIZE
      ) {
        const checks = batch.slice(start, start + DOCUMENT_SYNC_BATCH_SIZE);
        const userIds = [...new Set(checks.map((check) => check.userId))];
        void findDocumentSyncReaders(workspaceId, rootId, documentId, userIds)
          .then((readers) => {
            const allowed = new Map(
              readers.map((reader) => [
                reader.id,
                reader.root_type === 'space' ? reader.root_id : true,
              ])
            );
            for (const check of checks)
              check.resolve(allowed.get(check.userId) ?? false);
          })
          .catch((error: unknown) => {
            for (const check of checks) check.reject(error);
          });
      }
    });
  });
};

export const canSyncDocument = async (
  workspaceId: string,
  userId: string,
  rootId: string,
  documentId: string
) => !!(await getDocumentSyncAccess(workspaceId, userId, rootId, documentId));

// Reconcile affected Space roots while the workspace group-management lock is held.
// Direct grants remain authoritative in node attributes; they are never overwritten.
export const reconcileGroupCollaborations = async (
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  actorId: string
) => {
  const [spaces, users, members, grants, existing] = await Promise.all([
    trx
      .selectFrom('nodes')
      .select(['id', 'attributes'])
      .where('workspace_id', '=', workspaceId)
      .where('type', '=', 'space')
      .execute(),
    trx
      .selectFrom('users')
      .select(['id', 'role', 'status'])
      .where('workspace_id', '=', workspaceId)
      .execute(),
    trx
      .selectFrom('workspace_group_members')
      .select(['group_id', 'user_id'])
      .where('workspace_id', '=', workspaceId)
      .execute(),
    trx
      .selectFrom('workspace_group_grants')
      .select(['group_id', 'target_id', 'role'])
      .where('workspace_id', '=', workspaceId)
      .execute(),
    trx
      .selectFrom('collaborations')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .where('group_role', 'is not', null)
      .execute(),
  ]);
  const changed: { nodeId: string; userId: string }[] = [];
  for (const space of spaces) {
    const attributes = space.attributes as NodeAttributes;
    if (attributes.type !== 'space') continue;
    for (const user of users) {
      const current = existing.find(
        (row) => row.node_id === space.id && row.collaborator_id === user.id
      );
      const active = user.status === UserStatus.Active && user.role !== 'none';
      const groups = new Set(
        members
          .filter((row) => row.user_id === user.id)
          .map((row) => row.group_id)
      );
      let groupRole: GroupRole | null = null;
      if (active)
        for (const grant of grants)
          if (grant.target_id === space.id && groups.has(grant.group_id)) {
            groupRole = strongestRole(groupRole, grant.role) as GroupRole;
          }
      if (!groupRole && !current) continue;
      const role = strongestRole(
        active ? attributes.collaborators[user.id] : null,
        groupRole
      );
      if (!role) {
        await trx
          .updateTable('collaborations')
          .set({
            group_role: null,
            deleted_at: new Date(),
            deleted_by: actorId,
            updated_at: new Date(),
            updated_by: actorId,
          })
          .where('workspace_id', '=', workspaceId)
          .where('node_id', '=', space.id)
          .where('collaborator_id', '=', user.id)
          .execute();
      } else {
        await trx
          .insertInto('collaborations')
          .values({
            node_id: space.id,
            collaborator_id: user.id,
            workspace_id: workspaceId,
            role,
            group_role: groupRole,
            created_at: new Date(),
            created_by: actorId,
          })
          .onConflict((oc) =>
            oc.columns(['node_id', 'collaborator_id']).doUpdateSet({
              role,
              group_role: groupRole,
              deleted_at: null,
              deleted_by: null,
              updated_at: new Date(),
              updated_by: actorId,
            })
          )
          .execute();
      }
      changed.push({ nodeId: space.id, userId: user.id });
    }
  }
  return changed;
};

export const publishGroupChanges = (
  workspaceId: string,
  changed: { nodeId: string; userId: string }[]
) => {
  for (const row of changed)
    eventBus.publish({
      type: 'collaboration.updated',
      nodeId: row.nodeId,
      collaboratorId: row.userId,
      workspaceId,
    });
  // Existing clients already refresh their workspace on this invalidation.
  // No group directory or membership data is broadcast to ordinary users.
  eventBus.publish({ type: 'workspace.updated', workspaceId });
};
