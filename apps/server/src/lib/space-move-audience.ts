import type { Transaction } from 'kysely';

import {
  AccountStatus,
  extractNodeRole,
  UserStatus,
  type GroupRole,
  type Node,
  type NodeRole,
  type SpaceMoveAudience,
} from '@colanode/core';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { strongestRole } from '@colanode/server/lib/groups';

type Grant = {
  userId: string;
  targetId: string;
  role: GroupRole;
  includesFolders: boolean;
};

/**
 * The pages above the moved item whose shares reach it: those right above it,
 * and past a folder only for a page, and only by shares that include folders.
 */
const reachingPages = (above: Node[], type: Node['type']) => {
  const pages = new Map<string, { isPastFolder: boolean }>();
  let isPastFolder = false;
  for (const node of [...above].reverse()) {
    if (node.type === 'folder' && type === 'page') isPastFolder = true;
    else if (node.type === 'page') pages.set(node.id, { isPastFolder });
    else break;
  }
  return pages;
};

/** Who can read the item before and after the move, for both answers. */
export const readMoveAudience = async (
  trx: Transaction<DatabaseSchema>,
  input: {
    workspaceId: string;
    node: Node;
    // The path down to the current parent, and the one to the next.
    before: Node[];
    after: Node[];
    // Shares below the item, and on it.
    sharedIds: string[];
  }
): Promise<{ keep: SpaceMoveAudience; remove: SpaceMoveAudience }> => {
  const { workspaceId, node, before, after } = input;
  const inside = new Set(input.sharedIds);
  const targets = [
    ...new Set([...before, ...after].map(({ id }) => id).concat([...inside])),
  ];

  const users = await trx
    .selectFrom('users')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .select(['users.id', 'users.name', 'users.custom_name'])
    .where('users.workspace_id', '=', workspaceId)
    .where('users.status', '=', UserStatus.Active)
    .where('users.role', '!=', 'none')
    .where('accounts.status', '=', AccountStatus.Active)
    .orderBy('users.name')
    .orderBy('users.id')
    .execute();
  const direct = await trx
    .selectFrom('page_shares')
    .select([
      'viewer_id as userId',
      'page_id as targetId',
      'role',
      'include_folder_descendants as includesFolders',
    ])
    .where('page_id', 'in', targets)
    .execute();
  const grouped = await trx
    .selectFrom('workspace_group_grants as grant')
    .innerJoin('workspace_group_members as member', (join) =>
      join
        .onRef('member.group_id', '=', 'grant.group_id')
        .onRef('member.workspace_id', '=', 'grant.workspace_id')
    )
    .select([
      'member.user_id as userId',
      'grant.target_id as targetId',
      'grant.role',
      'grant.include_folder_descendants as includesFolders',
    ])
    .where('grant.workspace_id', '=', workspaceId)
    .where('grant.target_id', 'in', targets)
    .execute();

  const grants = new Map<string, Grant[]>();
  for (const grant of [...direct, ...grouped]) {
    const own = grants.get(grant.userId) ?? [];
    own.push(grant);
    grants.set(grant.userId, own);
  }

  const readsThrough = (path: Node[]) => {
    const space = path[0]!;
    const pages = reachingPages(path.slice(1), node.type);
    return (userId: string, own: Grant[]): NodeRole | null => {
      let groupRole: NodeRole | null = null;
      let shared: NodeRole | null = null;
      for (const grant of own) {
        if (grant.targetId === space.id)
          groupRole = strongestRole(groupRole, grant.role);
        const page = pages.get(grant.targetId);
        if (page && (!page.isPastFolder || grant.includesFolders))
          // Past a folder a share only lets people read.
          shared = strongestRole(
            shared,
            page.isPastFolder ? 'viewer' : grant.role
          );
      }
      const role = extractNodeRole(
        space,
        userId,
        groupRole ? { [space.id]: groupRole as GroupRole } : {}
      );
      return strongestRole(role, shared);
    };
  };
  const roleBefore = readsThrough(before);
  const roleAfter = readsThrough(after);

  const describe = (keeps: boolean): SpaceMoveAudience => {
    const audience: SpaceMoveAudience = { gains: [], loses: [], changes: [] };
    for (const user of users) {
      const person = { id: user.id, name: user.custom_name ?? user.name };
      const own = grants.get(user.id) ?? [];
      const within = own.filter((grant) => inside.has(grant.targetId));
      const onItem = within
        .filter((grant) => grant.targetId === node.id)
        .reduce<NodeRole | null>(
          (role, grant) => strongestRole(role, grant.role),
          null
        );
      const from = strongestRole(roleBefore(user.id, own), onItem);
      const to = strongestRole(roleAfter(user.id, own), keeps ? onItem : null);
      if (!from && to) audience.gains.push(person);
      else if (from && to) {
        if (from !== to) audience.changes.push({ ...person, from, to });
      } else if (from || (!keeps && within.length > 0)) {
        audience.loses.push({
          ...person,
          keepsShared: keeps && within.length > 0,
        });
      }
    }
    return audience;
  };
  return { keep: describe(true), remove: describe(false) };
};
