import { sql, type Transaction } from 'kysely';

import {
  hasNodeRole,
  type NodeRole,
  type NodeType,
  UserStatus,
  workspaceRootHeadersPageSize,
  type WorkspaceRootHeader,
  type WorkspaceRootHeaders,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { getUserGroupGrants } from '@colanode/server/lib/groups';
import type { WorkspaceContext } from '@colanode/server/types/api';

export const browseKinds = [
  'space',
  'page',
  'folder',
  'database',
  'record',
] as const;
type BrowseKind = (typeof browseKinds)[number];
type BrowseNode = {
  id: string;
  type: NodeType;
  parent_id: string | null;
  root_id: string;
  role: NodeRole | null;
  database_id: string | null;
};

const pageSize = 40;
const containerKinds: readonly NodeType[] = [
  'space',
  'page',
  'folder',
  'database',
];
const ownedKinds: readonly NodeType[] = ['page', 'folder', 'database'];
const itemName = sql<string>`coalesce(nullif(n.attributes->>'name', ''), 'Untitled')`;

type BrowseAccess = {
  workspaceId: string;
  userId: string;
  spaceGrants: Set<string>;
  pageGrants: Set<string>;
};

const withBrowseRead = <T>(
  workspace: WorkspaceContext,
  read: (trx: Transaction<DatabaseSchema>, access: BrowseAccess) => Promise<T>
) =>
  database
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute(async (trx) => {
      await sql`set local statement_timeout = '2s'`.execute(trx);
      const { id: workspaceId, user } = workspace;
      const member = await trx
        .selectFrom('users')
        .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
        .select('users.id')
        .where('users.id', '=', user.id)
        .where('users.account_id', '=', user.accountId)
        .where('users.workspace_id', '=', workspaceId)
        .where('users.role', '!=', 'none')
        .where('users.status', '=', UserStatus.Active)
        .where('workspaces.status', '=', WorkspaceStatus.Active)
        .executeTakeFirst();
      if (!member) return null;

      const spaceGrants = new Set<string>();
      const pageGrants = new Set<string>();
      for (const grant of await getUserGroupGrants(workspaceId, user.id, trx)) {
        if (grant.type === 'space') spaceGrants.add(grant.target_id);
        if (grant.type === 'page') pageGrants.add(grant.target_id);
      }
      return read(trx, {
        workspaceId,
        userId: user.id,
        spaceGrants,
        pageGrants,
      });
    });

const paginate = <Item extends { id: string }>(
  rows: Item[],
  limit = pageSize
) => ({
  items: rows.slice(0, limit),
  nextCursor: rows.length > limit ? rows[limit - 1]!.id : null,
});

const hasDirectRootGrant = (userId: string) => sql<boolean>`
  (n.attributes->'collaborators'->>${userId}::text)
    in ('viewer', 'collaborator', 'editor', 'admin')
`;

const canReadSpace = (access: BrowseAccess) => sql<boolean>`(
  ${hasDirectRootGrant(access.userId)}
  or n.id = any(${[...access.spaceGrants]}::varchar[])
)`;

export const readBrowseRoots = (workspace: WorkspaceContext, cursor?: string) =>
  withBrowseRead(workspace, async (trx, access) => {
    const rows = await trx
      .selectFrom('nodes as n')
      .select(['n.id', 'n.type as kind', itemName.as('name')])
      .where('n.workspace_id', '=', access.workspaceId)
      .where('n.id', '>', cursor ?? '')
      .where(chatPolicyAllowsNode(sql.ref('n.id'), access.workspaceId))
      .where((eb) =>
        eb.or([
          eb.and([
            eb('n.type', '=', 'space'),
            eb('n.parent_id', 'is', null),
            eb('n.id', '=', eb.ref('n.root_id')),
            canReadSpace(access),
          ]),
          eb.and([
            eb('n.type', '=', 'page'),
            eb.exists(
              eb
                .selectFrom('nodes as root')
                .select('root.id')
                .whereRef('root.id', '=', 'n.root_id')
            ),
            eb.or([
              sql<boolean>`n.id = any(${[...access.pageGrants]}::varchar[])`,
              eb.exists(
                eb
                  .selectFrom('page_shares as share')
                  .select('share.page_id')
                  .whereRef('share.page_id', '=', 'n.id')
                  .where('share.viewer_id', '=', access.userId)
                  .where('share.role', 'in', ['viewer', 'editor'])
              ),
            ]),
          ]),
        ])
      )
      .orderBy('n.id')
      .limit(pageSize + 1)
      .$narrowType<{ kind: 'space' | 'page' }>()
      .execute();
    return paginate(rows);
  });

export const readWorkspaceRootHeaders = (
  workspace: WorkspaceContext,
  cursor?: string
): Promise<WorkspaceRootHeaders | null> =>
  withBrowseRead(workspace, async (trx, access) => {
    const rows = await trx
      .selectFrom('collaborations as c')
      .innerJoin('nodes as n', (join) =>
        join
          .onRef('n.id', '=', 'c.node_id')
          .onRef('n.workspace_id', '=', 'c.workspace_id')
      )
      .select([
        'n.id',
        'n.type as kind',
        sql<
          string | null
        >`case when n.type = 'space' then nullif(n.attributes->>'name', '') end`.as(
          'name'
        ),
      ])
      .where('c.workspace_id', '=', access.workspaceId)
      .where('c.collaborator_id', '=', access.userId)
      .where('c.deleted_at', 'is', null)
      .where('n.parent_id', 'is', null)
      .whereRef('n.id', '=', 'n.root_id')
      .where('c.node_id', '>', cursor ?? '')
      .where(chatPolicyAllowsNode(sql.ref('n.id'), access.workspaceId))
      // The live ACL can revoke access while a sync collaboration still exists.
      .where((eb) =>
        eb.or([
          eb.and([eb('n.type', '=', 'space'), canReadSpace(access)]),
          eb.and([
            eb('n.type', '=', 'chat'),
            hasDirectRootGrant(access.userId),
          ]),
        ])
      )
      .orderBy('c.node_id')
      .limit(workspaceRootHeadersPageSize + 1)
      .$narrowType<Pick<WorkspaceRootHeader, 'kind'>>()
      .execute();
    return paginate(rows, workspaceRootHeadersPageSize);
  });

const resolveBrowseNode = async (
  trx: Transaction<DatabaseSchema>,
  access: BrowseAccess,
  nodeId: string
) => {
  // Follow current parent edges by primary key. Stored root IDs and transitive
  // path rows can lag a move, so neither is an authorization source.
  const { rows } = await sql<BrowseNode>`
    with recursive ancestry as (
      select id, type, parent_id, root_id,
        attributes->'collaborators'->>${access.userId}::text as role,
        attributes->>'databaseId' as database_id
      from nodes where id = ${nodeId} and workspace_id = ${access.workspaceId}
        and ${chatPolicyAllowsNode(nodeId, access.workspaceId)}
      union
      select parent.id, parent.type, parent.parent_id, parent.root_id,
        parent.attributes->'collaborators'->>${access.userId}::text,
        parent.attributes->>'databaseId'
      from nodes parent join ancestry child on parent.id = child.parent_id
      where parent.workspace_id = ${access.workspaceId}
    )
    select * from ancestry
  `.execute(trx);

  const ancestors = new Map(rows.map((row) => [row.id, row]));
  const node = ancestors.get(nodeId);
  if (!node || !browseKinds.some((kind) => kind === node.type)) return null;
  if (
    node.type === 'space' &&
    (node.parent_id !== null || node.root_id !== node.id)
  )
    return null;
  const parent = (row: BrowseNode) =>
    row.parent_id ? ancestors.get(row.parent_id) : undefined;
  const owningDatabase = parent(node);
  if (
    node.type === 'record' &&
    (owningDatabase?.type !== 'database' ||
      node.database_id !== owningDatabase.id)
  ) {
    return null;
  }

  const space = rows.find(
    (row) =>
      row.type === 'space' && row.parent_id === null && row.id === row.root_id
  );
  if (
    space &&
    ((space.role && hasNodeRole(space.role, 'viewer')) ||
      access.spaceGrants.has(space.id))
  ) {
    return { node, scope: 'space' as const };
  }

  // Match shared-page reads. Only a Page's own Page/Database children and an
  // owned Database's Records inherit the grant. A Folder cannot bridge it.
  let page =
    node.type === 'record' && owningDatabase
      ? parent(owningDatabase)
      : node.type === 'database'
        ? parent(node)
        : node;
  const sharedAncestors = new Set<string>();
  while (page?.type === 'page' && !sharedAncestors.has(page.id)) {
    sharedAncestors.add(page.id);
    page = parent(page);
  }
  if (!sharedAncestors.size || !ancestors.has(node.root_id)) return null;
  const hasShare =
    [...sharedAncestors].some((id) => access.pageGrants.has(id)) ||
    (await trx
      .selectFrom('page_shares')
      .select('page_id')
      .where('viewer_id', '=', access.userId)
      .where('role', 'in', ['viewer', 'editor'])
      .where('page_id', 'in', [...sharedAncestors])
      .executeTakeFirst());
  return hasShare ? { node, scope: 'page' as const } : null;
};

export const readBrowseNode = (workspace: WorkspaceContext, nodeId: string) =>
  withBrowseRead(workspace, async (trx, access) => {
    const resolved = await resolveBrowseNode(trx, access, nodeId);
    if (!resolved) return null;
    return trx
      .selectFrom('nodes as n')
      .select(['n.id', 'n.type as kind', itemName.as('name')])
      .where('n.id', '=', nodeId)
      .where('n.workspace_id', '=', access.workspaceId)
      .$narrowType<{ kind: BrowseKind }>()
      .executeTakeFirstOrThrow();
  });

export const browseChildrenQuery = (
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  parentId: string,
  parentKind: NodeType,
  scope: 'space' | 'page',
  cursor?: string
) => {
  // Page the authoritative parent edge. A stored path can still point to the
  // previous parent after a move and can lack the new parent entirely.
  const query = trx
    .selectFrom('nodes as n')
    .select(['n.id', 'n.type as kind', itemName.as('name')])
    .where('n.workspace_id', '=', workspaceId)
    .where('n.parent_id', '=', parentId)
    .where('n.id', '>', cursor ?? '')
    .where(chatPolicyAllowsNode(sql.ref('n.id'), workspaceId))
    .orderBy('n.id')
    .limit(pageSize + 1)
    .$narrowType<{ kind: BrowseKind }>();

  return parentKind === 'database'
    ? query
        .where('n.type', '=', 'record')
        .where(sql<boolean>`n.attributes->>'databaseId' = ${parentId}`)
    : query.where(
        'n.type',
        'in',
        scope === 'page' ? ['page', 'database'] : ownedKinds
      );
};

export const readBrowseChildren = (
  workspace: WorkspaceContext,
  nodeId: string,
  cursor?: string
) =>
  withBrowseRead(workspace, async (trx, access) => {
    const resolved = await resolveBrowseNode(trx, access, nodeId);
    if (!resolved || !containerKinds.includes(resolved.node.type)) return null;
    const rows = await browseChildrenQuery(
      trx,
      access.workspaceId,
      nodeId,
      resolved.node.type,
      resolved.scope,
      cursor
    ).execute();
    return paginate(rows);
  });
