import { sql, type Transaction } from 'kysely';

import {
  extractNodeName,
  extractNodeRole,
  hasNodeRole,
  richTextContentSchema,
  UserStatus,
  WorkspaceStatus,
  type Block,
  type GroupRole,
  type GroupRoles,
  type RichTextContent,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { getUserGroupGrants, strongestRole } from '@colanode/server/lib/groups';
import { mapNode } from '@colanode/server/lib/nodes';
import { sharedPageBody } from '@colanode/server/lib/page-shares';
import type { WorkspaceContext } from '@colanode/server/types/api';

const searchWindow = 64;
const maxSearchBodyBytes = 256 * 1024;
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
};

export type BodySearchResult = {
  id: string;
  kind: BodyKind;
  name: string | null;
  snippet: string;
};

export type BodySearchPage = {
  results: BodySearchResult[];
  nextCursor: string | null;
};

const withBodyRead = <Result>(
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

const readableBodies = async (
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
  for (const grant of grants) {
    if (grant.type === 'space') {
      groupRoles[grant.target_id] = strongestRole(
        groupRoles[grant.target_id],
        grant.role
      ) as GroupRole;
    } else if (grant.type === 'page') {
      groupPageIds.push(grant.target_id);
    }
  }

  const roots = await trx
    .selectFrom('nodes')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('parent_id', 'is', null)
    .whereRef('id', '=', 'root_id')
    .where('type', 'in', ['space', 'chat'])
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

  // Use the live parent edge to walk page shares. Enter an owned database from
  // a page and its own records from there. Folders and references grant no access.
  const scoped = trx.withRecursive(
    'shared(id, kind)',
    () => sql<{
      id: string;
      kind: 'page' | 'database' | 'record';
    }>`(
    select n.id, n.type
    from nodes n
    where n.workspace_id = ${workspaceId} and n.type = 'page'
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

  return scoped
    .selectFrom('nodes as n')
    .select(['n.id', 'n.type', 'n.attributes', fullAccess.as('fullAccess')])
    .where('n.workspace_id', '=', workspaceId)
    .where('n.type', 'in', ['page', 'record'])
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
        eb.exists(
          eb.selectFrom('shared').select('id').whereRef('id', '=', 'n.id')
        ),
      ])
    );
};

// Only visit blocks reachable from the body root. Filtering reference blocks
// also excludes blocks nested underneath them, including malformed orphan text.
const visibleBlocks = (id: string, content: RichTextContent) => {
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

export const readBodySnapshot = (
  workspace: WorkspaceContext,
  id: string,
  contentOnly = false
) =>
  withBodyRead(
    async (trx): Promise<BodySnapshot | 'too-large' | 'unavailable' | null> => {
      const readable = await readableBodies(trx, workspace);
      const node = await readable?.where('n.id', '=', id).executeTakeFirst();
      if (!node || (node.type !== 'page' && node.type !== 'record'))
        return null;

      const snapshot: BodySnapshot = {
        id,
        kind: node.type,
        mode: node.fullAccess ? 'crdt' : 'shared',
        revision: null,
        content: null,
        state: null,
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
                  visibleBlocks(id, content.data).map((block) => [
                    block.id,
                    block,
                  ])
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
        const doc = new YDoc(rows.map((row) => row.data));
        const content = richTextContentSchema.safeParse(
          doc.getObject<unknown>()
        );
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
    }
  );

const matchBody = (id: string, content: RichTextContent, query: string) => {
  for (const block of visibleBlocks(id, content)) {
    const text = (block.content ?? [])
      .map((leaf) => (leaf.type === 'text' ? (leaf.text ?? '') : ''))
      .join('');
    const folded = text.toLowerCase();
    const index = folded.indexOf(query);
    if (index === -1) continue;
    // Unicode case folding can change string length, so fall back to a preview
    // of the matching block when folded indexes cannot map to the original.
    const start = folded.length === text.length ? Math.max(0, index - 40) : 0;
    return text.slice(start, start + 180).toWellFormed();
  }
  return null;
};

export const searchBodies = (
  workspace: WorkspaceContext,
  input: { q: string; cursor?: string; limit: number }
) =>
  withBodyRead(async (trx): Promise<BodySearchPage> => {
    const results: BodySearchResult[] = [];
    const readable = await readableBodies(trx, workspace);
    if (!readable) return { results, nextCursor: null };

    // Paginate the authorized corpus with a bounded amount of body data per
    // request. A page can contain no matches and still have a continuation.
    const rows = await readable
      .innerJoin('documents as d', (join) =>
        join
          .onRef('d.id', '=', 'n.id')
          .onRef('d.workspace_id', '=', 'n.workspace_id')
      )
      .select('d.content')
      .where(
        sql<boolean>`octet_length(d.content::text) <= ${maxSearchBodyBytes}`
      )
      .$if(input.cursor !== undefined, (qb) =>
        qb.where('n.id', '>', input.cursor!)
      )
      .orderBy('n.id')
      .limit(searchWindow + 1)
      .execute();

    let scanned = 0;
    const query = input.q.toLowerCase();
    for (const row of rows.slice(0, searchWindow)) {
      scanned++;
      if (row.type !== 'page' && row.type !== 'record') continue;
      const content = richTextContentSchema.safeParse(row.content);
      if (!content.success) continue;
      const snippet = matchBody(row.id, content.data, query);
      if (snippet === null) continue;
      results.push({
        id: row.id,
        kind: row.type,
        name: extractNodeName(row.attributes),
        snippet,
      });
      if (results.length === input.limit) break;
    }

    return {
      results,
      nextCursor: rows.length > scanned ? rows[scanned - 1]!.id : null,
    };
  });
