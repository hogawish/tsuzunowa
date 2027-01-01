import { createHmac, timingSafeEqual } from 'node:crypto';

import { sql, type Kysely } from 'kysely';

import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { isArchived } from '@colanode/server/lib/archive-filter';
import {
  getBodyReadScope,
  withBodyRead,
} from '@colanode/server/lib/body-reads';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import {
  folderSharedPageAccess,
  getFolderSharePageIds,
} from '@colanode/server/lib/folder-share-reads';
import {
  listPartialSyncRoots,
  readPartialSyncScopes,
} from '@colanode/server/lib/partial-sync';
import type { WorkspaceContext } from '@colanode/server/types/api';

export type BodySearchResult = {
  id: string;
  kind: 'page' | 'record' | 'database';
  name: string | null;
  // Empty when the name matched.
  snippet: string;
  folderShareOnly?: true;
  archived?: true;
  // Set when only a page share opens the result. The shared screens address a
  // database, and a row in it, through the page that holds the database.
  shared?: { pageId: string; databaseId: string | null };
};

export type BodySearchPage = {
  results: BodySearchResult[];
  nextCursor: string | null;
};

export const bodySearchIndexReady = async (
  db: Kysely<DatabaseSchema> = database
): Promise<boolean> => {
  const result = await sql<{ ready: boolean }>`
    select current_schema() = 'public' and exists (
      select 1 from pg_catalog.pg_index
      where indexrelid = to_regclass('public.body_search_documents_grams_idx')
        and indrelid = to_regclass('public.body_search_documents')
        and indisvalid and indisready and indislive
    ) as ready
  `.execute(db);
  if (!result.rows[0]?.ready) return false;
  const state = await sql<{ ready: boolean }>`
    select s.backfill_through is null and not exists (
      select 1 from public.body_search_pending p
      where p.queued_at <= s.backfill_drain_before
    ) as ready
    from public.body_search_state s where singleton
  `.execute(db);
  return state.rows[0]?.ready === true;
};

type ReadScope = {
  workspaceId: string;
  userId: string;
  rootIds: string[];
  groupPageIds: string[];
  folderPageIds?: string[];
  /** What a page share reaches for somebody who does not see the space. */
  partialIds?: string[];
  /** Leaves out what is archived, unless this is set. */
  archived?: boolean;
};

type IndexedSearch = ReadScope & {
  query: string;
  after: string | null;
  limit: number;
};

type SearchRow = {
  id: string;
  kind: BodySearchResult['kind'];
  name: string | null;
  snippet: string;
  fullAccess: boolean;
  archived: boolean;
  folderShareOnly: boolean;
  parentId: string | null;
  grandparentId: string | null;
};

// Reads candidate c as row a if this person may open it, and returns nothing
// otherwise. The live ancestor walk applies the same shared-page and record
// rules as the snapshot. It starts from one hit and never expands a Space.
const readableCandidate = ({
  workspaceId,
  userId,
  rootIds,
  groupPageIds,
  folderPageIds = [],
  partialIds = [],
  archived = false,
}: ReadScope) => sql`
  cross join lateral (
    select n.id, n.type as kind, nullif(n.attributes->>'name', '') as name,
      access.full_access as "fullAccess",
      ${isArchived(sql.ref('n.id'))} as archived,
      not (access.full_access or access.shared or n.id = any(${partialIds}::varchar[])) as "folderShareOnly",
      n.parent_id as "parentId",
      (select p.parent_id from public.nodes p where p.id = n.parent_id) as "grandparentId"
    from public.nodes n
    cross join lateral (
      with recursive ancestors(id, parent_id, kind, share_path) as (
        select n.id, n.parent_id, n.type, true
        union
        select p.id, p.parent_id, p.type, a.share_path and (
          (a.kind = 'record' and p.type = 'database') or
          (a.kind = 'database' and p.type = 'page') or
          (a.kind = 'page' and p.type = 'page')
        )
        from ancestors a join public.nodes p on p.id = a.parent_id
        where p.workspace_id = n.workspace_id
      )
      select
        coalesce(bool_or(a.id = any(${rootIds}::varchar[])), false) as full_access,
        coalesce(bool_or(a.share_path and a.kind = 'page' and (
          a.id = any(${groupPageIds}::varchar[]) or exists (
            select 1 from public.page_shares s
            where s.page_id = a.id and s.viewer_id = ${userId}
          )
        )) and bool_or(a.id = n.root_id), false) as shared
      from ancestors a
    ) access
    where n.id = c.id and n.workspace_id = ${workspaceId}
      and n.type in ('page', 'record', 'database')
      and ${chatPolicyAllowsNode(sql.ref('n.id'), workspaceId)}
      and (${archived}::boolean or not ${isArchived(sql.ref('n.id'))})
      and (n.type <> 'record' or exists (
        select 1 from public.nodes parent
        where parent.id = n.parent_id and parent.workspace_id = n.workspace_id
          and parent.type = 'database' and parent.id = n.attributes->>'databaseId'
      ))
      and (access.full_access or access.shared or n.id = any(${partialIds}::varchar[])
        or ${folderSharedPageAccess(folderPageIds)})
    limit 1
  ) a
`;

// Where a name match sits in the results: the whole name, then its beginning,
// then anywhere in it, and the latest edit first within each.
type NamePosition = { rank: number; edited: string; id: string };

type NameSearch = ReadScope & {
  query: string;
  databases: boolean;
  after: NamePosition | null;
  limit: number;
};

// A name is short and one scan reads them all, so names need no index and one
// character is enough to search by. The Spaces and shared pages this person
// can open only narrow the scan. What they may see is decided per candidate,
// before a row is counted, returned, or put in a cursor. Both sorts use the
// same plain columns, so PostgreSQL 17 stops at the limit.
export const nameSearchQuery = ({
  query,
  databases,
  after,
  limit,
  ...scope
}: NameSearch) => sql<SearchRow & { rank: number; edited: string }>`
  with recursive beneath_shared(id) as (
    select unnest(${[...scope.groupPageIds, ...(scope.folderPageIds ?? [])]}::varchar[])
    union
    select page_id from public.page_shares where viewer_id = ${scope.userId}
    union
    select child.id from public.nodes child
    join beneath_shared parent on parent.id = child.parent_id
    where child.workspace_id = ${scope.workspaceId}
  ), matches as materialized (
    select n.id,
      case when folded.name = ${query} then 0
        when starts_with(folded.name, ${query}) then 1 else 2 end as rank,
      -(extract(epoch from coalesce(n.updated_at, n.created_at)) * 1000000)::bigint as age
    from public.nodes n
    cross join lateral (
      select public.tsuzunowa_body_search_fold(n.attributes->>'name') as name
    ) folded
    where n.workspace_id = ${scope.workspaceId}
      and n.type = any(${databases ? ['page', 'record', 'database'] : ['page', 'record']}::varchar[])
      and strpos(folded.name, ${query}) > 0
      and (n.root_id = any(${scope.rootIds}::varchar[]) or n.id = any(${scope.partialIds ?? []}::varchar[]) or n.id in (
        select id from beneath_shared
      ))
  ), candidates as materialized (
    select * from matches
    ${
      after === null
        ? sql``
        : sql`where (rank, age, id) > (${after.rank}::int, -(${after.edited}::bigint), ${after.id}::varchar)`
    }
    order by rank, age, id
  )
  select a.*, '' as snippet, c.rank, -c.age as edited
  from candidates c
  ${readableCandidate(scope)}
  order by c.rank, c.age, c.id
  limit ${limit}
`;

// Keep SQL candidates separate from authorized rows and exact body matches.
// A body whose name matches is left out, because its name was already found.
export const indexedBodySearchQuery = ({
  workspaceId,
  userId,
  rootIds,
  groupPageIds,
  folderPageIds,
  partialIds,
  archived,
  query,
  after,
  limit,
}: IndexedSearch) => sql<SearchRow>`
  with candidates as materialized (
    select d.id
    from public.body_search_documents d
    where d.workspace_id = ${workspaceId}
      and d.grams
        @> array_prepend('workspace:' || ${workspaceId}, array(
          select distinct gram collate "C"
          from public.tsuzunowa_body_search_grams(${query}, ${[...query].length === 2}, ${[...query].length >= 3}) gram
        ))
      ${after === null ? sql`` : sql`and d.id > ${after}`}
    order by d.id
  )
  select a.*, hit.snippet
  from candidates c
  ${readableCandidate({ workspaceId, userId, rootIds, groupPageIds, folderPageIds, partialIds, archived })}
  cross join lateral (
    select substr(line, greatest(1, position - 40), 180) as snippet
    from public.documents d
    cross join lateral public.tsuzunowa_body_search_lines(d.id, d.content) lines
    cross join lateral (
      select strpos(public.tsuzunowa_body_search_fold(lines.line), ${query}) as position
    ) match
    where d.id = a.id and d.workspace_id = ${workspaceId} and position > 0
      and strpos(coalesce(public.tsuzunowa_body_search_fold(a.name), ''), ${query}) = 0
      and octet_length(d.content::text) <= 262144
    order by block_id collate "C"
    limit 1
  ) hit
  order by c.id
  limit ${limit}
`;

const cursorSignature = (
  secret: string,
  workspace: WorkspaceContext,
  query: string,
  position: string
) =>
  createHmac('sha256', secret)
    .update(
      JSON.stringify([
        'body-search-v1',
        workspace.id,
        workspace.user.id,
        query,
        position,
      ])
    )
    .digest('base64url');

// Names come first, so a search is either still among them or past them all.
// A body position is the bare node ID it has always been.
export const searchCursorPattern =
  /^(?:[0-2]~\d{1,17}~)?[A-Za-z0-9_-]{1,30}\.[A-Za-z0-9_-]{43}$/;

const readNamePosition = (position: string): NamePosition | null => {
  const [rank, edited, id] = position.split('~');
  return rank && edited && id ? { rank: Number(rank), edited, id } : null;
};

/** What can be opened of a shared branch, and the page that it opens from. */
const partialSharePages = (
  nodes: { id: string; parent_id: string | null; type: string }[]
) => {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const pages = new Map<string, string>();
  for (const { id, parent_id, type } of nodes) {
    if (type === 'page') pages.set(id, id);
    if (type !== 'database' && type !== 'record') continue;
    let node = parent_id ? byId.get(parent_id) : undefined;
    if (type === 'record') {
      if (node?.type !== 'database') continue;
      node = node.parent_id ? byId.get(node.parent_id) : undefined;
    }
    while (node?.type === 'folder')
      node = node.parent_id ? byId.get(node.parent_id) : undefined;
    if (node?.type === 'page') pages.set(id, node.id);
  }
  return pages;
};

const toResult = (
  row: SearchRow,
  partialPages: Map<string, string>
): BodySearchResult => ({
  id: row.id,
  kind: row.kind,
  name: row.name,
  snippet: row.snippet,
  ...(row.folderShareOnly ? { folderShareOnly: true } : {}),
  ...(row.archived ? { archived: true } : {}),
  ...(!row.fullAccess && row.kind === 'database' && row.parentId
    ? {
        shared: {
          pageId: partialPages.get(row.id) ?? row.parentId,
          databaseId: row.id,
        },
      }
    : {}),
  ...(!row.fullAccess &&
  row.kind === 'record' &&
  row.parentId &&
  row.grandparentId
    ? {
        shared: {
          pageId: partialPages.get(row.id) ?? row.grandparentId,
          databaseId: row.parentId,
        },
      }
    : {}),
  ...(!row.fullAccess && row.kind === 'page' && !row.folderShareOnly
    ? { shared: { pageId: row.id, databaseId: null } }
    : {}),
});

export const searchBodies = async (
  workspace: WorkspaceContext,
  deviceId: string,
  input: {
    q: string;
    cursor?: string;
    limit: number;
    databases: boolean;
    archived?: boolean;
  }
) => {
  let partialGenerations: string[] = [];
  const result = await withBodyRead(
    async (trx): Promise<BodySearchPage | 'unavailable' | 'invalid-cursor'> => {
      const scope = await getBodyReadScope(trx, workspace);
      if (!scope) return { results: [], nextCursor: null };
      if (!(await bodySearchIndexReady(trx))) return 'unavailable';

      const device = await trx
        .selectFrom('devices')
        .select([
          'token_hash',
          sql<string>`public.tsuzunowa_body_search_fold(${input.q}::text)`.as(
            'query'
          ),
        ])
        .where('id', '=', deviceId)
        .where('account_id', '=', workspace.user.accountId)
        .executeTakeFirst();
      if (!device) return 'invalid-cursor';

      const { query, token_hash: secret } = device;
      let after: string | null = null;
      if (input.cursor !== undefined) {
        const [id, signature] = input.cursor.split('.');
        if (!id || !signature) return 'invalid-cursor';
        const expected = Buffer.from(
          cursorSignature(secret, workspace, query, id)
        );
        const actual = Buffer.from(signature);
        if (
          actual.length !== expected.length ||
          !timingSafeEqual(actual, expected)
        )
          return 'invalid-cursor';
        after = id;
      }

      const folderPageIds = await getFolderSharePageIds(
        trx,
        workspace.id,
        workspace.user.id,
        scope.groupFolderSharePageIds
      );
      const partial = input.archived
        ? []
        : await readPartialSyncScopes(trx, workspace);
      partialGenerations = partial.map(({ generation }) => generation);
      const partialPages = partialSharePages(
        partial.flatMap(({ nodes }) => nodes)
      );
      const search = {
        workspaceId: workspace.id,
        userId: workspace.user.id,
        ...scope,
        folderPageIds,
        partialIds: [...partialPages.keys()],
        archived: input.archived,
        query,
      };
      const wanted = input.limit + 1;
      const hits: { position: string; result: BodySearchResult }[] = [];
      const afterName = after === null ? null : readNamePosition(after);
      if (after === null || afterName) {
        const names = await nameSearchQuery({
          ...search,
          databases: input.databases,
          after: afterName,
          limit: wanted,
        }).execute(trx);
        for (const row of names.rows)
          hits.push({
            position: `${row.rank}~${row.edited}~${row.id}`,
            result: toResult(row, partialPages),
          });
      }
      // The body index holds pairs of characters at the least.
      if (hits.length < wanted && [...query].length >= 2) {
        const bodies = await indexedBodySearchQuery({
          ...search,
          after: afterName ? null : after,
          limit: wanted - hits.length,
        }).execute(trx);
        for (const row of bodies.rows)
          hits.push({ position: row.id, result: toResult(row, partialPages) });
      }
      const page = hits.slice(0, input.limit);
      const last = page.at(-1);
      return {
        results: page.map((hit) => hit.result),
        nextCursor:
          hits.length > page.length && last
            ? `${last.position}.${cursorSignature(secret, workspace, query, last.position)}`
            : null,
      };
    }
  );
  if (
    typeof result !== 'string' &&
    result.results.length &&
    partialGenerations.length
  ) {
    const current = await listPartialSyncRoots(workspace);
    if (
      current.length !== partialGenerations.length ||
      current.some(
        ({ generation }, index) => generation !== partialGenerations[index]
      )
    ) {
      return { results: [], nextCursor: null };
    }
  }
  return result;
};
