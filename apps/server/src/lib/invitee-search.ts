import { sql } from 'kysely';

import {
  AccountStatus,
  extractNodeRole,
  hasWorkspaceRole,
  type InviteeSearchInput,
  type InviteeSearchResult,
  type Node,
  type NodeRole,
  UserStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canReadChatNode } from '@colanode/server/lib/chat-policy';
import { config } from '@colanode/server/lib/config';
import { allowsWorkspaceInvitations } from '@colanode/server/lib/creation-policy';
import {
  getUserSpaceGroupRoles,
  strongestRole,
} from '@colanode/server/lib/groups';
import { fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import { getSharedPageRole } from '@colanode/server/lib/page-shares';
import type { WorkspaceContext } from '@colanode/server/types/api';

export const INVITEE_SEARCH_LIMIT = 10;
/** People outside the Workspace are found from this many characters. */
const SERVER_SEARCH_MIN_LENGTH = 2;

const readTargetTree = async (
  workspaceId: string,
  target: { type: 'page' | 'space'; id: string }
): Promise<Node[] | null> => {
  if (!(await canReadChatNode(workspaceId, target.id))) return null;
  const rows = await fetchNodeTree(target.id);
  const node = rows.at(-1);
  if (
    node?.id !== target.id ||
    node.type !== target.type ||
    rows.some((row) => row.workspace_id !== workspaceId)
  )
    return null;
  return rows.map(mapNode);
};

/**
 * Whether this person may look up accounts outside the Workspace. A server
 * that lets everyone create a team Workspace would otherwise open its list of
 * accounts to anyone who creates one.
 */
export const canSearchServerAccounts = ({ kind, user }: WorkspaceContext) =>
  kind === 'team' &&
  hasWorkspaceRole(user.role, 'admin') &&
  allowsWorkspaceInvitations(kind) &&
  config.workspace.creation !== 'all';

const normalizeQuery = (query: string) =>
  query.normalize('NFKC').replace(/\s+/g, '').toLowerCase();

/** Returns null when the caller may not invite to the target. */
export const searchInvitees = async (
  workspace: WorkspaceContext,
  { query: input, target }: InviteeSearchInput
): Promise<InviteeSearchResult | null> => {
  const { id: workspaceId, user } = workspace;
  if (!hasWorkspaceRole(user.role, 'collaborator')) return null;

  let tree: Node[] = [];
  if (target.type === 'workspace') {
    if (!hasWorkspaceRole(user.role, 'admin')) return null;
  } else {
    const nodes = await readTargetTree(workspaceId, target);
    if (!nodes || extractNodeRole(nodes, user.id, user.groupRoles) !== 'admin')
      return null;
    tree = nodes;
  }

  const query = normalizeQuery(input);
  if (!query) return { people: [] };
  const everyone =
    canSearchServerAccounts(workspace) &&
    [...query].length >= SERVER_SEARCH_MIN_LENGTH;

  const name = sql<string>`coalesce(member.custom_name, member.name, account.name)`;
  // Full-width letters and the space between names should not matter.
  const searchName = sql<string>`lower(regexp_replace(normalize(${name}, NFKC), '\\s', '', 'g'))`;
  // Match the domain only after a complete local part. Searching for a shared
  // domain would otherwise list everyone who has it.
  const emailMatch = query.includes('@')
    ? sql<boolean>`starts_with(lower(account.email), ${query}) and ${!query.startsWith('@')}`
    : sql<boolean>`strpos(split_part(lower(account.email), '@', 1), ${query}) > 0`;

  const rows = await database
    .selectFrom('accounts as account')
    .leftJoin('users as member', (join) =>
      join
        .onRef('member.account_id', '=', 'account.id')
        .on('member.workspace_id', '=', workspaceId)
    )
    .select([
      'account.email',
      'member.id as memberId',
      'member.role as memberRole',
      name.as('name'),
      sql<
        string | null
      >`coalesce(member.custom_avatar, member.avatar, account.avatar)`.as(
        'avatar'
      ),
    ])
    .where('account.status', '=', AccountStatus.Active)
    .where('account.id', '!=', user.accountId)
    .where((eb) =>
      eb.or([
        eb.and([
          eb('member.status', '=', UserStatus.Active),
          eb('member.role', '!=', 'none'),
        ]),
        // Someone removed from the Workspace has a row and stays hidden.
        ...(everyone ? [eb('member.id', 'is', null)] : []),
      ])
    )
    .where(sql<boolean>`(strpos(${searchName}, ${query}) > 0 or ${emailMatch})`)
    .orderBy(sql`member.id is null`)
    .orderBy(
      sql`not (starts_with(${searchName}, ${query}) or starts_with(lower(account.email), ${query}))`
    )
    .orderBy(searchName)
    .orderBy('account.id')
    .limit(INVITEE_SEARCH_LIMIT)
    .execute();

  const readNodeRole = async (memberId: string): Promise<NodeRole | null> =>
    strongestRole(
      extractNodeRole(
        tree,
        memberId,
        await getUserSpaceGroupRoles(workspaceId, memberId)
      ),
      target.type === 'page' ? await getSharedPageRole(tree, memberId) : null
    );

  return {
    people: await Promise.all(
      rows.map(async (row) => ({
        name: row.name,
        email: row.email,
        avatar: row.avatar,
        inWorkspace: row.memberId !== null,
        currentRole:
          row.memberId === null
            ? null
            : target.type === 'workspace'
              ? row.memberRole
              : await readNodeRole(row.memberId),
      }))
    ),
  };
};
