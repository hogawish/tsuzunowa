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
  includesEverything: boolean;
};

/**
 * What a moved item can hold, by who reads it. A share reaches the pages below
 * its page and the databases right in them. Past a folder it reaches pages
 * only, and only if it includes folders. The rest is for people of the Space.
 * For them a share can also reach everything below its page.
 */
const parts = ['pages', 'databases', 'folderPages', 'rest'] as const;
type Part = (typeof parts)[number];
type Reads = Record<Part, NodeRole | null>;

type ContentRow = { id: string; parent_id: string | null; type: string };

/** Sorts the item and everything below it into these parts. */
export const sortMoveContents = (
  rows: readonly ContentRow[],
  itemId: string
): Map<string, Part> => {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const sorted = new Map<string, Part>();
  const partOf = (row: ContentRow): Part => {
    const known = sorted.get(row.id);
    if (known) return known;
    const parent =
      row.id === itemId ? undefined : byId.get(row.parent_id ?? '');
    const above = parent && partOf(parent);
    const part = ((): Part => {
      if (!parent || !above) {
        if (row.type === 'page') return 'pages';
        return row.type === 'database' ? 'databases' : 'rest';
      }
      if (parent.type === 'folder') {
        // A folder directly in a page, or in others below one.
        if (row.type === 'page' && inFolders(parent)) return 'folderPages';
        return 'rest';
      }
      if (parent.type === 'page') {
        if (row.type === 'folder') return 'rest';
        if (row.type === 'database')
          return above === 'pages' ? 'databases' : 'rest';
        return above;
      }
      if (['page', 'database', 'folder'].includes(row.type)) return 'rest';
      return above;
    })();
    sorted.set(row.id, part);
    return part;
  };
  /** Whether only pages and folders lie between the item and this folder. */
  const inFolders = (row: ContentRow): boolean => {
    if (row.type !== 'page' && row.type !== 'folder') return false;
    if (row.id === itemId) return true;
    const parent = byId.get(row.parent_id ?? '');
    return !!parent && inFolders(parent);
  };
  for (const row of rows) partOf(row);
  return sorted;
};

/** The pages right above an item, and those past a folder. */
const reachingPages = (above: Node[]) => {
  const pages = new Map<string, { isPastFolder: boolean }>();
  let isPastFolder = false;
  for (const node of [...above].reverse()) {
    if (node.type === 'folder') isPastFolder = true;
    else if (node.type === 'page') pages.set(node.id, { isPastFolder });
    else break;
  }
  return pages;
};

const strongest = (roles: (NodeRole | null)[]) =>
  roles.reduce<NodeRole | null>(strongestRole, null);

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
    contents: Map<string, Part>;
  }
): Promise<{ keep: SpaceMoveAudience; remove: SpaceMoveAudience }> => {
  const { workspaceId, node, before, after, contents } = input;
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
      'include_everything as includesEverything',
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
      'grant.include_everything as includesEverything',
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

  const held = new Set(contents.values());
  // A folder is only a name to someone who reads none of what it holds.
  const itemParts: Part[] =
    node.type === 'folder'
      ? held.has('folderPages')
        ? ['folderPages', 'rest']
        : ['rest']
      : [node.type === 'page' ? 'pages' : 'databases'];

  const readsThrough = (path: Node[]) => {
    const space = path[0]!;
    const above = reachingPages(path.slice(1));
    const anywhereAbove = new Set(path.map(({ id }) => id));
    return (userId: string, own: Grant[], withItsOwn: boolean): Reads => {
      const groupRole = strongest(
        own.filter(({ targetId }) => targetId === space.id).map((g) => g.role)
      );
      const role = extractNodeRole(
        space,
        userId,
        groupRole ? { [space.id]: groupRole as GroupRole } : {}
      );
      const reads: Reads = {
        pages: role,
        databases: role,
        folderPages: role,
        rest: role,
      };
      const add = (part: Part, shared: NodeRole) => {
        reads[part] = strongestRole(reads[part], shared);
      };
      const seesSpace = role !== null;
      for (const grant of own) {
        const { targetId, role, includesFolders } = grant;
        const isOnItem = withItsOwn && targetId === node.id;
        if (
          seesSpace &&
          grant.includesEverything &&
          (isOnItem || anywhereAbove.has(targetId))
        )
          for (const part of parts) add(part, role);
        const page = above.get(targetId);
        if (!isOnItem && !page) continue;
        // Past a folder a share only lets people read.
        if (includesFolders) add('folderPages', 'viewer');
        // A folder has no share of its own, and nothing else to reach.
        if (node.type === 'folder') continue;
        if (isOnItem || !page?.isPastFolder) {
          add('pages', role);
          add('databases', role);
        } else if (includesFolders) add('pages', 'viewer');
      }
      return reads;
    };
  };
  const readsBefore = readsThrough(before);
  const readsAfter = readsThrough(after);

  const describe = (keeps: boolean): SpaceMoveAudience => {
    const gains: SpaceMoveAudience['gains'] = [];
    const loses: SpaceMoveAudience['loses'] = [];
    const changes: SpaceMoveAudience['changes'] = [];
    const moreInside: SpaceMoveAudience['loses'] = [];
    const lessInside: SpaceMoveAudience['loses'] = [];
    for (const user of users) {
      const person = { id: user.id, name: user.custom_name ?? user.name };
      const own = grants.get(user.id) ?? [];
      const within = own.filter((grant) => inside.has(grant.targetId));
      const old = readsBefore(user.id, own, true);
      const next = readsAfter(user.id, own, keeps);
      const from = strongest(itemParts.map((part) => old[part]));
      const to = strongest(itemParts.map((part) => next[part]));
      const keepsShared = keeps && within.length > 0;
      if (!from && to) gains.push(person);
      else if (from && to) {
        if (from !== to) changes.push({ ...person, from, to });
        if (parts.some((part) => held.has(part) && !old[part] && next[part]))
          moreInside.push({ ...person, keepsShared });
        const losesOwnShare =
          !keeps &&
          within.some(({ targetId }) => !next[contents.get(targetId)!]);
        if (
          losesOwnShare ||
          parts.some((part) => held.has(part) && old[part] && !next[part])
        )
          lessInside.push({ ...person, keepsShared });
      } else if (from || (!keeps && within.length > 0)) {
        loses.push({ ...person, keepsShared });
      }
    }
    return { gains, loses, changes, moreInside, lessInside };
  };
  return { keep: describe(true), remove: describe(false) };
};
