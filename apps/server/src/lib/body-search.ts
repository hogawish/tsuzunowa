import { createHmac, timingSafeEqual } from 'node:crypto';

import { sql, type Kysely } from 'kysely';

import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import {
  getBodyReadScope,
  withBodyRead,
} from '@colanode/server/lib/body-reads';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import {
  folderSharedPageAccess,
  getFolderSharePageIds,
} from '@colanode/server/lib/folder-share-reads';
import type { WorkspaceContext } from '@colanode/server/types/api';

export type BodySearchResult = {
  id: string;
  kind: 'page' | 'record';
  name: string | null;
  snippet: string;
  folderShareOnly?: true;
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

type IndexedSearch = {
  workspaceId: string;
  userId: string;
  rootIds: string[];
  groupPageIds: string[];
  folderPageIds?: string[];
  query: string;
  after: string | null;
  limit: number;
};

// Keep SQL candidates separate from authorized rows and exact body matches.
// The live ancestor walk applies the same shared-page and record rules as the
// snapshot, but starts from an index hit and never expands an entire Space.
export const indexedBodySearchQuery = ({
  workspaceId,
  userId,
  rootIds,
  groupPageIds,
  folderPageIds = [],
  query,
  after,
  limit,
}: IndexedSearch) => sql<
  Omit<BodySearchResult, 'folderShareOnly'> & { folderShareOnly: boolean }
>`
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
  select a.id, a.kind, a.name, hit.snippet, a."folderShareOnly"
  from candidates c
  cross join lateral (
    select n.id, n.type as kind, nullif(n.attributes->>'name', '') as name,
      not access.existing as "folderShareOnly"
    from public.nodes n
    cross join lateral (
      select exists (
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
        select 1 from ancestors a
        where a.id = any(${rootIds}::varchar[]) or (
          a.share_path and a.kind = 'page' and (
            a.id = any(${groupPageIds}::varchar[]) or exists (
              select 1 from public.page_shares s
              where s.page_id = a.id and s.viewer_id = ${userId}
            )
          )
        )
      ) as existing
    ) access
    where n.id = c.id and n.workspace_id = ${workspaceId} and n.type in ('page', 'record')
      and ${chatPolicyAllowsNode(sql.ref('n.id'), workspaceId)}
      and (n.type = 'page' or exists (
        select 1 from public.nodes parent
        where parent.id = n.parent_id and parent.workspace_id = n.workspace_id
          and parent.type = 'database' and parent.id = n.attributes->>'databaseId'
      ))
      and (access.existing or ${folderSharedPageAccess(folderPageIds)})
    limit 1
  ) a
  cross join lateral (
    select substr(line, greatest(1, position - 40), 180) as snippet
    from public.documents d
    cross join lateral public.tsuzunowa_body_search_lines(d.id, d.content) lines
    cross join lateral (
      select strpos(public.tsuzunowa_body_search_fold(lines.line), ${query}) as position
    ) match
    where d.id = a.id and d.workspace_id = ${workspaceId} and position > 0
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
  documentId: string
) =>
  createHmac('sha256', secret)
    .update(
      JSON.stringify([
        'body-search-v1',
        workspace.id,
        workspace.user.id,
        query,
        documentId,
      ])
    )
    .digest('base64url');

export const searchBodies = (
  workspace: WorkspaceContext,
  deviceId: string,
  input: { q: string; cursor?: string; limit: number }
) =>
  withBodyRead(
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
      let after = null;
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
      const { rows } = await indexedBodySearchQuery({
        workspaceId: workspace.id,
        userId: workspace.user.id,
        ...scope,
        folderPageIds,
        query,
        after,
        limit: input.limit + 1,
      }).execute(trx);
      const results = rows.slice(0, input.limit);
      const last = results.at(-1);
      return {
        results: results.map(({ folderShareOnly, ...result }) =>
          folderShareOnly ? { ...result, folderShareOnly: true } : result
        ),
        nextCursor:
          rows.length > results.length && last
            ? `${last.id}.${cursorSignature(secret, workspace, query, last.id)}`
            : null,
      };
    }
  );
