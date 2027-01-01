import { sql, type Transaction } from 'kysely';

import {
  extractNodeRole,
  hasNodeRole,
  richTextContentSchema,
  UserStatus,
  WorkspaceStatus,
  type Block,
  type BodyState,
  type GroupRole,
  type GroupRoles,
  type RichTextContent,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import {
  chatPolicyAllowsNode,
  nodeOutsideConversations,
} from '@colanode/server/lib/chat-policy';
import { config } from '@colanode/server/lib/config';
import {
  folderSharedPageAccess,
  getFolderSharePageIds,
} from '@colanode/server/lib/folder-share-reads';
import { getUserGroupGrants, strongestRole } from '@colanode/server/lib/groups';
import { mapNode } from '@colanode/server/lib/nodes';
import { sharedPageBody } from '@colanode/server/lib/page-shares';
import type { WorkspaceContext } from '@colanode/server/types/api';

const maxSnapshotUpdateBytes = 8 * 1024 * 1024;
const maxSnapshotUpdates = 2048;

type BodyKind = 'page' | 'record';

export type BodySnapshot = {
  id: string;
  kind: BodyKind;
  mode: 'crdt' | 'shared';
  revision: string | null;
  content: RichTextContent | null;
  state: string | null;
  offlineAllowed: boolean;
  folderShareOnly?: true;
};

export const withBodyRead = <Result>(
  read: (trx: Transaction<DatabaseSchema>) => Promise<Result>
) =>
  database
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute(async (trx) => {
      await sql`set local statement_timeout = '2s'`.execute(trx);
      return read(trx);
    });

export const getBodyReadScope = async (
  trx: Transaction<DatabaseSchema>,
  workspace: WorkspaceContext
) => {
  const { id: workspaceId, user } = workspace;
  const member = await trx
    .selectFrom('users')
    .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
    .select('users.id')
    .where('users.id', '=', user.id)
    .where('users.account_id', '=', user.accountId)
    .where('users.workspace_id', '=', workspaceId)
    .where('users.status', '=', UserStatus.Active)
    .where('users.role', '!=', 'none')
    .where('workspaces.status', '=', WorkspaceStatus.Active)
    .executeTakeFirst();
  if (!member) return null;

  const grants = await getUserGroupGrants(workspaceId, user.id, trx);
  const groupRoles: GroupRoles = {};
  const groupPageIds: string[] = [];
  const groupFolderSharePageIds: string[] = [];
  for (const grant of grants) {
    if (grant.type === 'space') {
      groupRoles[grant.target_id] = strongestRole(
        groupRoles[grant.target_id],
        grant.role
      ) as GroupRole;
    } else if (grant.type === 'page') {
      groupPageIds.push(grant.target_id);
      if (grant.include_folder_descendants) {
        groupFolderSharePageIds.push(grant.target_id);
      }
    }
  }

  const roots = await trx
    .selectFrom('nodes')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('parent_id', 'is', null)
    .whereRef('id', '=', 'root_id')
    .where('type', 'in', config.chat.enabled ? ['space', 'chat'] : ['space'])
    .where(
      sql<boolean>`
      (attributes->'collaborators' ? ${user.id}
      or id = any(${Object.keys(groupRoles)}::varchar[]))
    `
    )
    .execute();
  const rootIds = roots.flatMap((root) => {
    const role = extractNodeRole(mapNode(root), user.id, groupRoles);
    return role && hasNodeRole(role, 'viewer') ? [root.id] : [];
  });

  return { rootIds, groupPageIds, groupFolderSharePageIds };
};

const readableBodies = async (
  trx: Transaction<DatabaseSchema>,
  workspace: WorkspaceContext
) => {
  const scope = await getBodyReadScope(trx, workspace);
  if (!scope) return null;
  const { id: workspaceId, user } = workspace;
  const { rootIds, groupPageIds, groupFolderSharePageIds } = scope;
  const folderPageIds = await getFolderSharePageIds(
    trx,
    workspaceId,
    user.id,
    groupFolderSharePageIds
  );

  // Use the live parent edge to walk page shares. Enter an owned database from
  // a page and its own records from there. Folder opt-ins are evaluated separately.
  const scoped = trx.withRecursive(
    'shared(id, kind)',
    () => sql<{
      id: string;
      kind: 'page' | 'database' | 'record';
    }>`(
    select n.id, n.type
    from nodes n
    where n.workspace_id = ${workspaceId} and n.type = 'page'
      and exists (select 1 from nodes root where root.id = n.root_id)
      and (n.id = any(${groupPageIds}::varchar[]) or exists (
        select 1 from page_shares s
        where s.page_id = n.id and s.viewer_id = ${user.id}
      ))
    union
    select n.id, n.type
    from nodes n join shared s on s.id = n.parent_id
    where n.workspace_id = ${workspaceId} and (
      (s.kind = 'page' and n.type in ('page', 'database')) or
      (s.kind = 'database' and n.type = 'record'
        and n.attributes->>'databaseId' = s.id)
    )
  )  `
  );
  const fullAccess = sql<boolean>`
    exists (
      with recursive ancestors(id, parent_id) as (
        select parent.id, parent.parent_id from nodes parent
        where parent.id = n.parent_id and parent.workspace_id = n.workspace_id
        union
        select parent.id, parent.parent_id
        from nodes parent join ancestors a on parent.id = a.parent_id
        where parent.workspace_id = n.workspace_id
      )
      select 1 from ancestors where id = any(${rootIds}::varchar[])
    )
  `;
  const legacySharedAccess = sql<boolean>`
    exists (select 1 from shared where shared.id = n.id)
  `;

  return scoped
    .selectFrom('nodes as n')
    .select([
      'n.id',
      'n.type',
      'n.attributes',
      fullAccess.as('fullAccess'),
      legacySharedAccess.as('legacySharedAccess'),
    ])
    .where('n.workspace_id', '=', workspaceId)
    .where('n.type', 'in', ['page', 'record'])
    .where(chatPolicyAllowsNode(sql.ref('n.id'), workspaceId))
    .where(
      sql<boolean>`
      (n.type = 'page' or exists (
        select 1 from nodes parent
        where parent.id = n.parent_id and parent.workspace_id = n.workspace_id
          and parent.type = 'database' and parent.id = n.attributes->>'databaseId'
      ))
    `
    )
    .where((eb) =>
      eb.or([
        fullAccess,
        legacySharedAccess,
        folderSharedPageAccess(folderPageIds),
      ])
    );
};

// Only visit blocks reachable from the body root. Filtering reference blocks
// also excludes blocks nested underneath them, including malformed orphan text.
export const visibleBlocks = (id: string, content: RichTextContent) => {
  const children = new Map<string, Block[]>();
  for (const [key, block] of Object.entries(sharedPageBody(content).blocks)) {
    if (key !== block.id || key === id) continue;
    const siblings = children.get(block.parentId) ?? [];
    siblings.push(block);
    children.set(block.parentId, siblings);
  }

  const blocks = [...(children.get(id) ?? [])];
  for (const block of blocks) {
    for (const child of children.get(block.id) ?? []) blocks.push(child);
  }
  return blocks;
};

export const readBodyPresence = (workspace: WorkspaceContext, id: string) =>
  withBodyRead(async (trx) => {
    const readable = await readableBodies(trx, workspace);
    return readable
      ?.clearSelect()
      .leftJoin('documents as d', (join) =>
        join
          .onRef('d.id', '=', 'n.id')
          .onRef('d.workspace_id', '=', 'n.workspace_id')
      )
      .select('d.revision')
      .where('n.id', '=', id)
      .executeTakeFirst();
  });

type ReadableBody = {
  id: string;
  type: string;
  fullAccess: boolean;
  legacySharedAccess: boolean;
  offlineAllowed: boolean;
};

/** The bodies among these that the caller may read. */
const readReadableBodies = async (
  trx: Transaction<DatabaseSchema>,
  workspace: WorkspaceContext,
  ids: string[]
): Promise<ReadableBody[]> => {
  const readable = await readableBodies(trx, workspace);
  const offlineAllowed = config.chat.enabled
    ? nodeOutsideConversations(sql.ref('n.id'), workspace.id)
    : sql<boolean>`true`;
  return (
    (await readable
      ?.select(offlineAllowed.as('offlineAllowed'))
      .where('n.id', 'in', ids)
      .execute()) ?? []
  );
};

export const readBodySnapshot = (
  workspace: WorkspaceContext,
  id: string,
  contentOnly = false
) =>
  withBodyRead(async (trx) => {
    const [node] = await readReadableBodies(trx, workspace, [id]);
    return node ? readSnapshot(trx, workspace, node, contentOnly) : null;
  });

/**
 * Reads the states of several bodies for somebody who copies many rows. What
 * the caller sees only a part of is left out, and so is everything after the
 * answer has grown to `maxSnapshotUpdateBytes`.
 */
export const readBodySnapshots = (
  workspace: WorkspaceContext,
  ids: string[]
): Promise<BodyState[]> =>
  withBodyRead(async (trx) => {
    const nodes = (await readReadableBodies(trx, workspace, ids)).filter(
      (node) => node.fullAccess
    );
    if (nodes.length === 0) return [];
    const written = new Set(
      (
        await trx
          .selectFrom('documents')
          .select('id')
          .where('workspace_id', '=', workspace.id)
          .where(
            'id',
            'in',
            nodes.map((node) => node.id)
          )
          .execute()
      ).map((row) => row.id)
    );

    const states: BodyState[] = [];
    let bytes = 0;
    for (const node of nodes) {
      if (!written.has(node.id)) {
        states.push({ id: node.id, revision: null, state: null });
        continue;
      }
      if (bytes >= maxSnapshotUpdateBytes) continue;
      const snapshot = await readSnapshot(trx, workspace, node, false);
      if (!snapshot || typeof snapshot === 'string') continue;
      const { id, revision, state } = snapshot;
      const size = state?.length ?? 0;
      // One that is too much on top of the others goes in a request of its own.
      if (states.length > 0 && bytes + size > maxSnapshotUpdateBytes) continue;
      bytes += size;
      states.push({ id, revision, state });
    }
    return states;
  });

const readSnapshot = async (
  trx: Transaction<DatabaseSchema>,
  workspace: WorkspaceContext,
  node: ReadableBody,
  contentOnly: boolean
): Promise<BodySnapshot | 'too-large' | 'unavailable' | null> => {
  const { id } = node;
  if (node.type !== 'page' && node.type !== 'record') return null;

  const folderShareOnly = !node.fullAccess && !node.legacySharedAccess;
  const snapshot: BodySnapshot = {
    id,
    kind: node.type,
    mode: node.fullAccess ? 'crdt' : 'shared',
    revision: null,
    content: null,
    state: null,
    offlineAllowed: node.offlineAllowed && !folderShareOnly,
    ...(folderShareOnly ? { folderShareOnly: true } : {}),
  };
  const document = await trx
    .selectFrom('documents')
    .select([
      'revision',
      sql<boolean>`octet_length(content::text) > ${maxSnapshotUpdateBytes}`.as(
        'tooLarge'
      ),
    ])
    .where('id', '=', id)
    .where('workspace_id', '=', workspace.id)
    .executeTakeFirst();
  if (!document) return snapshot;
  if (document.tooLarge) return 'too-large';

  if (contentOnly || snapshot.mode === 'shared') {
    const row = await trx
      .selectFrom('documents')
      .select('content')
      .where('id', '=', id)
      .where('workspace_id', '=', workspace.id)
      .executeTakeFirstOrThrow();
    const content = richTextContentSchema.safeParse(row.content);
    if (!content.success) return 'unavailable';
    snapshot.revision = document.revision;
    snapshot.content =
      snapshot.mode === 'crdt'
        ? content.data
        : {
            type: 'rich_text',
            blocks: Object.fromEntries(
              visibleBlocks(id, content.data).map((block) => [block.id, block])
            ),
          };
    return snapshot;
  }

  const updates = trx
    .selectFrom('document_updates')
    .where('document_id', '=', id)
    .where('workspace_id', '=', workspace.id);
  const budget = await updates
    .select(
      sql<boolean>`
    count(*) > ${maxSnapshotUpdates}
    or coalesce(sum(octet_length(data)), 0) > ${maxSnapshotUpdateBytes}
  `.as('tooLarge')
    )
    .executeTakeFirstOrThrow();
  if (budget.tooLarge) return 'too-large';

  const rows = await updates
    .select(['data', 'revision'])
    .orderBy('revision', 'asc')
    .execute();
  const revision = rows.at(-1)?.revision;
  if (!revision || BigInt(revision) < BigInt(document.revision))
    return 'unavailable';

  try {
    const doc = new YDoc(
      rows.map((row) => row.data),
      id
    );
    const content = richTextContentSchema.safeParse(doc.getObject<unknown>());
    if (!content.success) return 'unavailable';
    return {
      ...snapshot,
      revision,
      content: content.data,
      state: doc.getEncodedState(),
    };
  } catch {
    return 'unavailable';
  }
};
