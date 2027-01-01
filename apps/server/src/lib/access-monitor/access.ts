import { sql } from 'kysely';

import {
  AccountStatus,
  type AccessGrant,
  type AccessItem,
  type AccessItemReport,
  type AccessPerson,
  type AccessPersonReport,
  type AccessReason,
  type AccessTargetType,
  extractNodeCollaborators,
  extractNodeName,
  extractNodeRole,
  type NodeRole,
  type WorkspaceRole,
} from '@colanode/core';
import { canEnterWorkspace } from '@colanode/server/api/client/plugins/workspace-auth';
import { database } from '@colanode/server/data/database';
import type { SelectNode } from '@colanode/server/data/schema';
import { allowsSpaceCreation } from '@colanode/server/lib/creation-policy';
import {
  getRootSyncAccess,
  getPageRoles,
  getUserGroupGrants,
  readUserGrants,
  strongestRole,
} from '@colanode/server/lib/groups';
import { fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import { getPageTree, readPageAccess } from '@colanode/server/lib/page-access';
import type { PageGrant } from '@colanode/server/lib/page-shares';

// A report asks many small questions. Leave most of the connection pool to
// the people using the server meanwhile.
const parallelReads = 4;

export const mapWithLimit = async <T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>
): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(parallelReads, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]!);
      }
    })
  );
  return results;
};

const once = <T>(work: (key: string) => Promise<T>) => {
  const results = new Map<string, Promise<T>>();
  return (key: string) => {
    let result = results.get(key);
    if (!result) results.set(key, (result = work(key)));
    return result;
  };
};

/** The latest sign-in or sync of each account's signed-in devices. */
export const lastActive = sql<Date | null>`(
  select max(greatest(device.created_at, device.synced_at, device.token_generated_at))
  from devices device where device.account_id = accounts.id
)`;

const isRoot = (type: string) => type === 'space' || type === 'chat';

/**
 * Reads who can open what in one workspace. Every answer comes from the checks
 * that the server itself uses to open a page (`readPageAccess`), to sync a
 * space or chat (`getRootSyncAccess`), and to enter the workspace
 * (`canEnterWorkspace`). The reasons are read from what those checks found.
 *
 * `readerId` is the workspace member who asks. Names of what they cannot open
 * are withheld. It is null for a server operator who is not a member.
 *
 * `readsReasonsAs` is their role when they ask as a member of the workspace.
 * Without it, no reason is shown.
 */
export const createAccessReader = (
  workspaceId: string,
  readerId: string | null,
  { readsReasonsAs }: { readsReasonsAs?: WorkspaceRole } = {}
) => {
  const groupGrants = once((userId) => getUserGroupGrants(workspaceId, userId));
  const grants = once((userId) => readUserGrants(workspaceId, userId));
  const groupRoles = once(async (userId): Promise<Record<string, NodeRole>> => {
    const { spaceRoles, pages } = await grants(userId);
    return { ...spaceRoles, ...getPageRoles(pages) };
  });
  const pageTree = once((pageId) => getPageTree(workspaceId, pageId));

  const readRoot = async (row: SelectNode, userId: string) => {
    if (!(await getRootSyncAccess(workspaceId, userId, row.id))) return null;
    const node = mapNode(row);
    const reasons: AccessReason[] = [];
    const direct = extractNodeCollaborators(node)[userId];
    if (direct) reasons.push({ via: 'direct', role: direct });
    for (const grant of await groupGrants(userId))
      if (grant.type === 'space' && grant.target_id === row.id)
        reasons.push({
          via: 'group',
          role: grant.role,
          groupId: grant.group_id,
          groupName: grant.name,
        });
    if (!reasons.length) reasons.push({ via: 'other' });
    return {
      role: extractNodeRole(node, userId, await groupRoles(userId)) ?? 'viewer',
      reasons,
    } as const;
  };

  const readPage = async (pageId: string, userId: string) => {
    const tree = await pageTree(pageId);
    const access = await readPageAccess(tree, userId, await groupRoles(userId));
    const role = strongestRole(access.role, access.shareRole);
    if (!tree.length || !role) return null;
    const reasons: AccessReason[] = [];
    const root = tree[0]!;
    if (access.role) {
      const direct = extractNodeCollaborators(tree)[userId];
      if (direct) reasons.push({ via: 'direct', role: direct });
      for (const grant of await groupGrants(userId))
        if (grant.type === 'space' && grant.target_id === root.id)
          reasons.push({
            via: 'group',
            role: grant.role,
            groupId: grant.group_id,
            groupName: grant.name,
          });
    }
    const shares: PageGrant[] = [
      ...access.directShares,
      ...access.folderShares,
    ];
    // Those that reach here past more than pages, or with more than they show.
    const above = new Set(tree.map(({ id }) => id));
    for (const grant of (await grants(userId)).pages)
      if (
        above.has(grant.page_id) &&
        !shares.some(
          (share) =>
            share.include_everything &&
            share.role === grant.role &&
            share.page_id === grant.page_id &&
            share.groupId === grant.groupId
        )
      )
        shares.push({
          ...grant,
          include_folder_descendants: false,
          include_everything: true,
        });
    for (const share of shares)
      reasons.push({
        via: 'share',
        role: share.role,
        page: await readItem(share.page_id),
        includesFolders: share.include_folder_descendants,
        ...(share.include_everything && { includesEverything: true }),
        groupId: share.groupId,
        groupName: share.name,
      });
    if (!reasons.length) reasons.push({ via: 'other' });
    return { role, reasons };
  };

  const readerCanOpen = once(async (nodeId) => {
    if (!readerId) return false;
    const row = await readNode(nodeId);
    if (!row) return false;
    if (isRoot(row.type)) return !!(await readRoot(row, readerId));
    if (row.type === 'page') {
      const access = await readPageAccess(
        await pageTree(nodeId),
        readerId,
        await groupRoles(readerId)
      );
      return !!(access.role || access.shareRole);
    }
    const tree = (await fetchNodeTree(nodeId)).map(mapNode);
    return extractNodeRole(tree, readerId, await groupRoles(readerId)) !== null;
  });

  const readNode = once((nodeId) =>
    database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', nodeId)
      .where('workspace_id', '=', workspaceId)
      .executeTakeFirst()
  );

  /** A space or page for display, without its name if the reader may not open it. */
  const readItem = async (
    nodeId: string,
    type: AccessTargetType = 'page'
  ): Promise<AccessItem> => {
    const row = await readNode(nodeId);
    if (!row) return { id: nodeId, type, name: null, deleted: true };
    const item = { id: nodeId, type: row.type as AccessTargetType };
    if (!(await readerCanOpen(nodeId)))
      return { ...item, name: null, hidden: true };
    return { ...item, name: extractNodeName(row.attributes) };
  };

  const people = async (): Promise<AccessPerson[]> => {
    const rows = await database
      .selectFrom('users')
      .innerJoin('accounts', 'accounts.id', 'users.account_id')
      .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
      .leftJoin(
        'workspace_space_creators as creator',
        'creator.user_id',
        'users.id'
      )
      .select([
        'creator.user_id as chosen_creator',
        'workspaces.space_creation_admins_only',
        'workspaces.space_creation_selected',
        'users.id',
        'users.account_id',
        'users.name',
        'users.custom_name',
        'users.email',
        'users.role as user_role',
        'users.status as user_status',
        'workspaces.status as status',
        'accounts.status as account_status',
        lastActive.as('last_active_at'),
      ])
      .where('users.workspace_id', '=', workspaceId)
      .orderBy('users.name')
      .orderBy('users.id')
      .execute();
    return rows.map((row) => {
      // They keep their place in the workspace, but the server lets them in
      // nowhere until the account is resumed.
      const suspended = row.account_status === AccountStatus.Suspended;
      const canEnter = !suspended && canEnterWorkspace(row);
      return {
        userId: row.id,
        accountId: row.account_id,
        name: row.custom_name || row.name,
        email: row.email,
        role: row.user_role,
        canEnter,
        suspended,
        canCreateSpaces:
          canEnter &&
          allowsSpaceCreation({
            userId: row.id,
            role: row.user_role,
            adminsOnly: row.space_creation_admins_only,
            selected: row.space_creation_selected,
            chosen: row.chosen_creator !== null,
          }),
        lastActiveAt: row.last_active_at?.toISOString() ?? null,
      };
    });
  };

  /** Spaces, chats, and the pages that someone or some group was given. */
  const nodes = once((_: string) =>
    database
      .selectFrom('nodes')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .where((eb) =>
        eb.or([
          eb('type', 'in', ['space', 'chat']),
          eb(
            'id',
            'in',
            eb
              .selectFrom('page_shares')
              .innerJoin('users', 'users.id', 'page_shares.viewer_id')
              .select('page_shares.page_id')
              .where('users.workspace_id', '=', workspaceId)
          ),
          eb(
            'id',
            'in',
            eb
              .selectFrom('workspace_group_grants')
              .select('target_id')
              .where('workspace_id', '=', workspaceId)
          ),
        ])
      )
      .orderBy('type', 'desc')
      .orderBy('created_at')
      .orderBy('id')
      .execute()
  );

  const items = async (): Promise<AccessItem[]> =>
    mapWithLimit(await nodes(''), (row) => readItem(row.id));

  const readPerson = async (
    person: AccessPerson
  ): Promise<AccessPersonReport> => {
    if (!person.canEnter) return { person, items: [] };
    const rows = await nodes('');
    const shares = await database
      .selectFrom('page_shares')
      .select('page_id')
      .where('viewer_id', '=', person.userId)
      .execute();
    const given = new Set([
      ...shares.map((share) => share.page_id),
      ...(await groupGrants(person.userId)).map((grant) => grant.target_id),
    ]);
    const grants: AccessGrant[] = [];
    for (const row of rows) {
      // Pages inside an accessible space follow the space. List only those
      // that were given to this person by themselves.
      const access = isRoot(row.type)
        ? await readRoot(row, person.userId)
        : given.has(row.id)
          ? await readPage(row.id, person.userId)
          : null;
      if (access)
        grants.push({
          item: await readItem(row.id),
          role: access.role,
          // A share of a page above has a line of its own in this list.
          reasons: access.reasons.filter(
            (reason) => reason.via !== 'share' || reason.page.id === row.id
          ),
        });
    }
    return { person, items: grants };
  };

  const readItemPeople = async (
    nodeId: string
  ): Promise<Omit<AccessItemReport, 'canBecomeAdmin'> | null> => {
    const row = await readNode(nodeId);
    if (!row || (!isRoot(row.type) && row.type !== 'page')) return null;
    const found = await mapWithLimit(await people(), async (person) => {
      if (!person.canEnter) return null;
      const access = isRoot(row.type)
        ? await readRoot(row, person.userId)
        : await readPage(row.id, person.userId);
      return (
        access && {
          person,
          role: access.role,
          reasons: [...access.reasons],
        }
      );
    });
    return {
      item: await readItem(nodeId),
      people: found.filter((entry) => entry !== null),
    };
  };

  /** Whether they may read why an owner became administrator of this space. */
  const canReadReason = async (spaceId: string): Promise<boolean> => {
    if (!readsReasonsAs || !readerId) return false;
    if (readsReasonsAs === 'owner') return true;
    const row = await readNode(spaceId);
    return (
      row?.type === 'space' &&
      extractNodeCollaborators(mapNode(row))[readerId] === 'admin'
    );
  };

  return { people, items, readPerson, readItemPeople, readItem, canReadReason };
};

export type AccessReader = ReturnType<typeof createAccessReader>;

/**
 * Reads a workspace for a server operator. They see the names of what they can
 * open as a member of that workspace, and of nothing else.
 */
export const createOperatorAccessReader = async (
  workspaceId: string,
  accountId: string
): Promise<AccessReader> => {
  const member = await database
    .selectFrom('users')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('account_id', '=', accountId)
    .executeTakeFirst();
  return createAccessReader(workspaceId, member?.id ?? null);
};
