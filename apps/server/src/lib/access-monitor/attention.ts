import { sql } from 'kysely';

import {
  type AccessAttention,
  type AccessPerson,
  AccountStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { readActiveSpaceAdmins } from '@colanode/server/lib/active-space-admins';
import { readServerOperatorIds } from '@colanode/server/lib/server-operators';

import { type AccessReader, lastActive, mapWithLimit } from './access';
import { readAccessHistory } from './history';

export const unusedDays = 90;
export const recentDays = 30;
const recentLimit = 100;

const isUnused = (at: Date | string | null) =>
  !at || Date.now() - new Date(at).getTime() > unusedDays * 86_400_000;

// A key that was made recently has not had the time to be unused.
const isKeyUnused = (key: { last_used_at: Date | null; created_at: Date }) =>
  isUnused(key.last_used_at ?? key.created_at);

/** Keys that work now. `null` means the keys that act on the whole server. */
const readKeys = async (
  workspaceId: string | null
): Promise<AccessAttention['keys']> => {
  const agentKeys = await database
    .selectFrom('agent_keys')
    .innerJoin('accounts', 'accounts.id', 'agent_keys.account_id')
    .select([
      'agent_keys.id',
      'agent_keys.name',
      'agent_keys.created_at',
      'agent_keys.last_used_at',
      'agent_keys.expires_at',
      'accounts.name as account_name',
    ])
    .where('revoked_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .where((eb) =>
      workspaceId === null
        ? eb('allow_workspace_creation', '=', true)
        : eb.or([
            eb.and([
              eb('workspace_id', '=', workspaceId),
              eb('primary_scope_revoked_at', 'is', null),
            ]),
            sql<boolean>`created_workspace_scopes ? ${workspaceId}`,
          ])
    )
    .execute();
  const managementKeys = await database
    .selectFrom('agent_management_keys')
    .innerJoin('accounts', 'accounts.id', 'agent_management_keys.account_id')
    .select([
      'agent_management_keys.id',
      'agent_management_keys.name',
      'agent_management_keys.created_at',
      'agent_management_keys.last_used_at',
      'agent_management_keys.expires_at',
      'accounts.name as account_name',
    ])
    .where('revoked_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .where('workspace_id', workspaceId === null ? 'is' : '=', workspaceId)
    .execute();
  return [
    ...managementKeys.map((key) => ({ key, type: 'management_key' as const })),
    ...agentKeys.map((key) => ({ key, type: 'agent_key' as const })),
  ]
    .map(({ key, type }) => ({
      id: key.id,
      type,
      name: key.name,
      accountName: key.account_name,
      lastUsedAt: key.last_used_at?.toISOString() ?? null,
      expiresAt: key.expires_at.toISOString(),
      unused: isKeyUnused(key),
    }))
    .sort((a, b) => Number(b.unused) - Number(a.unused));
};

/** A personal workspace has one person, so its Spaces are left out. */
const readSpacesWithFewAdmins = async (
  workspaceId: string,
  reader: AccessReader,
  people: AccessPerson[]
): Promise<AccessAttention['spacesWithFewAdmins']> => {
  const workspace = await database
    .selectFrom('workspaces')
    .select('kind')
    .where('id', '=', workspaceId)
    .executeTakeFirst();
  if (workspace?.kind === 'personal') return [];
  const spaces = (await readActiveSpaceAdmins(database, workspaceId))
    .filter(({ adminIds }) => adminIds.length < 2)
    .sort((a, b) => a.adminIds.length - b.adminIds.length);
  return mapWithLimit(spaces, async ({ spaceId, adminIds }) => {
    const admin = people.find((person) => person.userId === adminIds[0]);
    return {
      space: await reader.readItem(spaceId, 'space'),
      admin: admin
        ? { userId: admin.userId, name: admin.name, email: admin.email }
        : null,
    };
  });
};

export const readWorkspaceAttention = async (
  workspaceId: string,
  reader: AccessReader
): Promise<AccessAttention> => {
  const people = (await reader.people()).filter((person) => person.canEnter);
  const names = new Map(people.map((person) => [person.userId, person.name]));
  const [guests, keys, recent, shares, groupShares] = await Promise.all([
    mapWithLimit(
      people.filter((person) => person.role === 'guest'),
      reader.readPerson
    ),
    readKeys(workspaceId),
    readAccessHistory(
      workspaceId,
      async () => reader,
      { strongWithinDays: recentDays },
      recentLimit
    ),
    database
      .selectFrom('page_shares')
      .innerJoin('users', 'users.id', 'page_shares.viewer_id')
      .select([
        'page_shares.page_id',
        'page_shares.viewer_id',
        'page_shares.role',
        'page_shares.include_folder_descendants',
        'page_shares.include_everything',
      ])
      .where('users.workspace_id', '=', workspaceId)
      .orderBy('page_shares.page_id')
      .execute(),
    database
      .selectFrom('workspace_group_grants as grant')
      .innerJoin('workspace_groups as group', 'group.id', 'grant.group_id')
      .innerJoin('nodes', 'nodes.id', 'grant.target_id')
      .select([
        'grant.target_id',
        'grant.group_id',
        'grant.role',
        'grant.include_folder_descendants',
        'grant.include_everything',
        'group.name',
      ])
      .where('grant.workspace_id', '=', workspaceId)
      .where('nodes.type', '=', 'page')
      .orderBy('grant.target_id')
      .execute(),
  ]);
  return {
    unusedDays,
    recentDays,
    guests,
    admins: people
      .filter((person) => person.role === 'owner' || person.role === 'admin')
      .map(({ accountId, name, email, role, lastActiveAt }) => ({
        accountId,
        name,
        email,
        role,
        lastActiveAt,
        unused: isUnused(lastActiveAt),
      })),
    keys,
    openShares: await mapWithLimit(
      [
        ...shares
          // Someone who was removed or suspended keeps the row but cannot come in.
          .filter((share) => names.has(share.viewer_id))
          .map((share) => ({
            pageId: share.page_id,
            subject: {
              type: 'user' as const,
              id: share.viewer_id,
              name: names.get(share.viewer_id)!,
            },
            role: share.role,
            includesFolders: share.include_folder_descendants,
            ...(share.include_everything && { includesEverything: true }),
          })),
        ...groupShares.map((share) => ({
          pageId: share.target_id,
          subject: {
            type: 'group' as const,
            id: share.group_id,
            name: share.name,
          },
          role: share.role,
          includesFolders: share.include_folder_descendants,
          ...(share.include_everything && { includesEverything: true }),
        })),
      ],
      async ({ pageId, ...share }) => ({
        page: await reader.readItem(pageId),
        ...share,
      })
    ),
    recentStrong: recent.entries,
    spacesWithFewAdmins: await readSpacesWithFewAdmins(
      workspaceId,
      reader,
      people
    ),
  };
};

export const readServerAttention = async (
  readerFor: (workspaceId: string) => Promise<AccessReader>
): Promise<AccessAttention> => {
  const operators = await readServerOperatorIds();
  const [accounts, keys, recent] = await Promise.all([
    operators.length
      ? database
          .selectFrom('accounts')
          .select(['id', 'name', 'email', lastActive.as('last_active_at')])
          .where('id', 'in', operators)
          .where('status', '!=', AccountStatus.Suspended)
          .orderBy('name')
          .execute()
      : [],
    readKeys(null),
    readAccessHistory(
      null,
      readerFor,
      { strongWithinDays: recentDays },
      recentLimit
    ),
  ]);
  return {
    unusedDays,
    recentDays,
    guests: [],
    admins: accounts.map((account) => ({
      accountId: account.id,
      name: account.name,
      email: account.email,
      role: 'operator',
      lastActiveAt: account.last_active_at?.toISOString() ?? null,
      unused: isUnused(account.last_active_at),
    })),
    keys,
    openShares: [],
    recentStrong: recent.entries,
    spacesWithFewAdmins: [],
  };
};
