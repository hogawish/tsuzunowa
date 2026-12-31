import { createHash, randomBytes } from 'node:crypto';

import { sql, type Kysely, type Transaction } from 'kysely';

import {
  AccountStatus,
  UserStatus,
  WorkspaceStatus,
  extractNodeRole,
  type Node,
  type PageShareSubject,
  type PageShareFolderPreview,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema, SelectNode } from '@colanode/server/data/schema';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import {
  getUserGroupGrants,
  getUserSpaceGroupRoles,
} from '@colanode/server/lib/groups';
import { mapNode } from '@colanode/server/lib/nodes';

type Connection = Kysely<DatabaseSchema>;
export class PageShareScopeError extends Error {
  constructor(
    public readonly statusCode: 404 | 409,
    message: string
  ) {
    super(message);
  }
}
const unavailable = () =>
  new PageShareScopeError(404, 'Page sharing is unavailable.');
const stale = () =>
  new PageShareScopeError(409, 'The sharing scope changed. Preview it again.');
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Current parent_id is authoritative, never links or the asynchronous path cache. */
export const readPageSharingTree = async (
  workspaceId: string,
  pageId: string,
  db: Connection = database
): Promise<SelectNode[]> => {
  const { rows } = await sql<SelectNode & { visited: string[] }>`
    WITH RECURSIVE chain AS (
      SELECT n.*, ARRAY[n.id::text] AS visited FROM nodes n
      WHERE n.id=${pageId} AND n.workspace_id=${workspaceId} AND n.type='page'
        AND ${chatPolicyAllowsNode(pageId, workspaceId)}
      UNION ALL
      SELECT p.*, c.visited || p.id::text FROM nodes p JOIN chain c ON p.id=c.parent_id
      WHERE p.workspace_id=${workspaceId} AND p.root_id=c.root_id
        AND NOT (p.id::text=ANY(c.visited))
    ) SELECT * FROM chain ORDER BY cardinality(visited) DESC
  `.execute(db);
  const root = rows[0],
    leaf = rows.at(-1);
  if (
    !root ||
    root.type !== 'space' ||
    root.parent_id !== null ||
    root.id !== root.root_id ||
    leaf?.id !== pageId
  )
    return [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (
      row.workspace_id !== workspaceId ||
      row.root_id !== root.id ||
      row.attributes.type !== row.type
    )
      return [];
    if (
      index &&
      (row.parent_id !== rows[index - 1]!.id ||
        !('parentId' in row.attributes) ||
        row.attributes.parentId !== row.parent_id)
    )
      return [];
  }
  return rows;
};

const activeUser = async (
  workspaceId: string,
  userId: string,
  db: Connection,
  lock = false
) => {
  const query = db
    .selectFrom('users')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
    .select('users.id')
    .where('users.id', '=', userId)
    .where('users.workspace_id', '=', workspaceId)
    .where('users.status', '=', UserStatus.Active)
    .where('users.role', '!=', 'none')
    .where('accounts.status', '=', AccountStatus.Active)
    .where('workspaces.status', '=', WorkspaceStatus.Active);
  return (
    lock ? query.forShare(['users', 'accounts', 'workspaces']) : query
  ).executeTakeFirst();
};

/** Only grants that cross a folder. Ordinary page grants keep their old role. */
export const getFolderSharedPageGrants = async (
  nodes: readonly Node[],
  viewerId: string,
  db: Connection = database
) => {
  const leaf = nodes.at(-1);
  if (leaf?.type !== 'page') return [];
  const user = await db
    .selectFrom('users')
    .select('workspace_id')
    .where('id', '=', viewerId)
    .executeTakeFirst();
  if (!user || !(await activeUser(user.workspace_id, viewerId, db))) return [];
  const tree = await readPageSharingTree(user.workspace_id, leaf.id, db);
  const pages: string[] = [];
  let crossedFolder = false;
  for (let index = tree.length - 1; index >= 0; index--) {
    const node = tree[index]!;
    if (node.type === 'folder') crossedFolder = true;
    else if (node.type !== 'page') break;
    else if (crossedFolder) pages.push(node.id);
  }
  if (!pages.length) return [];
  const individual = await db
    .selectFrom('page_shares')
    .select(['page_id', 'include_everything'])
    .where('viewer_id', '=', viewerId)
    .where('page_id', 'in', pages)
    .where('include_folder_descendants', '=', true)
    .execute();
  const groups = (
    await getUserGroupGrants(user.workspace_id, viewerId, db)
  ).filter(
    (grant) =>
      grant.type === 'page' &&
      grant.include_folder_descendants &&
      pages.includes(grant.target_id)
  );
  return [
    ...individual.map((grant) => ({
      page_id: grant.page_id,
      role: 'viewer' as const,
      include_folder_descendants: true,
      include_everything: grant.include_everything,
    })),
    ...groups.map((grant) => ({
      page_id: grant.target_id,
      role: 'viewer' as const,
      include_folder_descendants: true,
      include_everything: grant.include_everything,
      groupId: grant.group_id,
      name: grant.name,
    })),
  ];
};

export const canViewFolderSharedPage = async (
  nodes: readonly Node[],
  viewerId: string
) => (await getFolderSharedPageGrants(nodes, viewerId)).length > 0;

export const readFolderScopePages = async (
  workspaceId: string,
  pageId: string,
  rootId: string,
  db: Connection = database,
  onlyFolderChildren = false
) => {
  const sourceTree = await readPageSharingTree(workspaceId, pageId, db);
  if (!sourceTree.length || sourceTree[0]!.id !== rootId)
    return { rows: [], pages: [] };
  const { rows } = await sql<
    SelectNode & { visited: string[]; crossed_folder: boolean }
  >`
    WITH RECURSIVE children AS (
      SELECT n.*, ARRAY[n.id::text] AS visited, false AS crossed_folder FROM nodes n
      WHERE n.id=${pageId} AND n.workspace_id=${workspaceId} AND n.root_id=${rootId} AND n.type='page'
      UNION ALL
      SELECT n.*, c.visited || n.id::text, c.crossed_folder OR n.type='folder'
      FROM nodes n JOIN children c ON n.parent_id=c.id
      WHERE n.workspace_id=${workspaceId} AND n.root_id=${rootId} AND n.type IN ('page','folder')
        AND (NOT ${onlyFolderChildren} OR c.id=${pageId} OR c.type='folder')
        AND n.attributes->>'type'=n.type AND n.attributes->>'parentId'=n.parent_id
        AND NOT (n.id::text=ANY(c.visited))
    ) SELECT * FROM children ORDER BY id
  `.execute(db);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return {
    rows,
    pages: rows
      .filter((row) => row.type === 'page' && row.crossed_folder)
      .map((row) => ({
        id: row.id,
        name: ('name' in row.attributes ? row.attributes.name : '') ?? '',
        path: row.visited.slice(1, -1).map((id) => {
          const parent = byId.get(id)!;
          return {
            id,
            name:
              ('name' in parent.attributes ? parent.attributes.name : '') ?? '',
            type: parent.type as 'page' | 'folder',
          };
        }),
      })),
  };
};

const subjectId = (subject: PageShareSubject) =>
  subject.kind === 'viewer' ? subject.viewerId : subject.groupId;

const prepareScope = async (
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  actorId: string,
  pageId: string,
  subject: PageShareSubject
) => {
  if (!(await activeUser(workspaceId, actorId, trx, true))) throw unavailable();
  const tree = await readPageSharingTree(workspaceId, pageId, trx);
  if (!tree.length) throw unavailable();
  await trx
    .selectFrom('nodes')
    .select('id')
    .where(
      'id',
      'in',
      tree.map((row) => row.id)
    )
    .forShare()
    .execute();
  const currentTree = await readPageSharingTree(workspaceId, pageId, trx);
  if (
    digest(tree.map((row) => [row.id, row.revision, row.parent_id])) !==
    digest(currentTree.map((row) => [row.id, row.revision, row.parent_id]))
  )
    throw stale();
  const roles = await getUserSpaceGroupRoles(workspaceId, actorId, trx, true);
  if (extractNodeRole(currentTree.map(mapNode), actorId, roles) !== 'admin')
    throw unavailable();
  let grant;
  if (subject.kind === 'viewer') {
    if (!(await activeUser(workspaceId, subject.viewerId, trx, true)))
      throw unavailable();
    grant = await trx
      .selectFrom('page_shares')
      .select([
        'role',
        'include_folder_descendants',
        sql<string>`xmin::text`.as('version'),
      ])
      .where('page_id', '=', pageId)
      .where('viewer_id', '=', subject.viewerId)
      .forUpdate()
      .executeTakeFirst();
  } else {
    const group = await trx
      .selectFrom('workspace_groups')
      .select('id')
      .where('id', '=', subject.groupId)
      .where('workspace_id', '=', workspaceId)
      .forShare()
      .executeTakeFirst();
    if (!group) throw unavailable();
    grant = await trx
      .selectFrom('workspace_group_grants')
      .select([
        'role',
        'include_folder_descendants',
        sql<string>`xmin::text`.as('version'),
      ])
      .where('workspace_id', '=', workspaceId)
      .where('target_id', '=', pageId)
      .where('group_id', '=', subject.groupId)
      .forUpdate()
      .executeTakeFirst();
  }
  if (!grant) throw unavailable();
  const scope = await readFolderScopePages(
    workspaceId,
    pageId,
    currentTree[0]!.id,
    trx
  );
  return {
    tree: currentTree,
    grant,
    pages: scope.pages,
    snapshotHash: digest([
      subject,
      grant,
      currentTree.map((row) => [
        row.id,
        row.revision,
        row.parent_id,
        row.root_id,
      ]),
      scope.rows.map((row) => [
        row.id,
        row.revision,
        row.parent_id,
        row.root_id,
      ]),
    ]),
  };
};

export const previewPageFolderScope = async (
  workspaceId: string,
  actorId: string,
  pageId: string,
  subject: PageShareSubject
): Promise<PageShareFolderPreview> =>
  database.transaction().execute(async (trx) => {
    const current = await prepareScope(
      trx,
      workspaceId,
      actorId,
      pageId,
      subject
    );
    await trx
      .deleteFrom('page_share_scope_previews')
      .where('expires_at', '<=', new Date())
      .execute();
    const token = randomBytes(32).toString('hex'),
      expiresAt = new Date(Date.now() + 10 * 60_000);
    await trx
      .insertInto('page_share_scope_previews')
      .values({
        token_hash: digest(token),
        workspace_id: workspaceId,
        actor_id: actorId,
        page_id: pageId,
        subject_type: subject.kind,
        subject_id: subjectId(subject),
        snapshot_hash: current.snapshotHash,
        expires_at: expiresAt,
      })
      .execute();
    const page = current.tree.at(-1)!;
    return {
      page: {
        id: page.id,
        name: ('name' in page.attributes ? page.attributes.name : '') ?? '',
      },
      subject,
      includeFolderDescendants: current.grant.include_folder_descendants,
      pages: current.pages,
      includesFuturePages: true,
      previewToken: token,
      expiresAt: expiresAt.toISOString(),
    };
  });

export const setPageFolderScope = async (
  workspaceId: string,
  actorId: string,
  pageId: string,
  subject: PageShareSubject,
  enabled: boolean,
  previewToken?: string
) =>
  database.transaction().execute(async (trx) => {
    const current = await prepareScope(
      trx,
      workspaceId,
      actorId,
      pageId,
      subject
    );
    if (enabled) {
      if (!previewToken) throw stale();
      const preview = await trx
        .selectFrom('page_share_scope_previews')
        .selectAll()
        .where('token_hash', '=', digest(previewToken))
        .where('workspace_id', '=', workspaceId)
        .where('actor_id', '=', actorId)
        .where('page_id', '=', pageId)
        .where('subject_type', '=', subject.kind)
        .where('subject_id', '=', subjectId(subject))
        .where('expires_at', '>', new Date())
        .forUpdate()
        .executeTakeFirst();
      if (
        !preview ||
        preview.expires_at.getTime() <= Date.now() ||
        preview.snapshot_hash !== current.snapshotHash
      )
        throw stale();
      await trx
        .deleteFrom('page_share_scope_previews')
        .where('token_hash', '=', preview.token_hash)
        .execute();
    }
    if (subject.kind === 'viewer')
      await trx
        .updateTable('page_shares')
        .set({ include_folder_descendants: enabled })
        .where('page_id', '=', pageId)
        .where('viewer_id', '=', subject.viewerId)
        .execute();
    else
      await trx
        .updateTable('workspace_group_grants')
        .set({ include_folder_descendants: enabled })
        .where('workspace_id', '=', workspaceId)
        .where('target_id', '=', pageId)
        .where('group_id', '=', subject.groupId)
        .execute();
  });
