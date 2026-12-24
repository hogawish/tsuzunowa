import { sql } from 'kysely';

import { parseNotionSourceUrl } from '@colanode/core';
import type { WorkspaceContext } from '@colanode/server/types/api';

import { withBodyRead, getBodyReadScope } from './body-reads';
import { chatPolicyAllowsNode } from './chat-policy';
import {
  folderSharedPageAccess,
  getFolderSharePageIds,
} from './folder-share-reads';

export const searchSource = (
  workspace: WorkspaceContext,
  input: { url: string; after?: string }
) =>
  withBodyRead(async (trx) => {
    const source = parseNotionSourceUrl(input.url);
    if (!source) return null;
    const account = await trx
      .selectFrom('accounts')
      .select('id')
      .where('id', '=', workspace.user.accountId)
      .where('status', '=', 1)
      .executeTakeFirst();
    if (!account) return { results: [], nextCursor: null };
    const scope = await getBodyReadScope(trx, workspace);
    if (!scope) return { results: [], nextCursor: null };
    const folderPageIds = await getFolderSharePageIds(
      trx,
      workspace.id,
      workspace.user.id,
      scope.groupFolderSharePageIds
    );
    const metadata = sql.join(
      [
        sql`(n.attributes->'metadata') @> ${JSON.stringify({ 'notion.id': source.id })}::jsonb`,
        ...source.urls.map(
          (url) =>
            sql`(n.attributes->'metadata') @> ${JSON.stringify({ 'notion.url': url })}::jsonb`
        ),
      ],
      sql` or `
    );
    const result = await sql<{
      id: string;
      kind: 'page' | 'database' | 'record';
      name: string | null;
      mode: 'normal' | 'shared';
      pageId: string | null;
      databaseId: string | null;
      origin: Record<string, string> | null;
    }>`
    with candidates as materialized (
      select n.id from nodes n where n.workspace_id=${workspace.id}
        and n.attributes ? 'metadata' and (${metadata})
        and coalesce(n.attributes->'metadata'->>'notion.id',${source.id})=${source.id}
      union
      select n.id from notion_migration_entries e
        join notion_migration_runs r on r.id=e.run_id and r.workspace_id=${workspace.id} and r.kind='zip'
        join nodes n on n.id=e.destination_id and n.workspace_id=r.workspace_id
      where e.kind='zip-binding' and e.state='confirmed' and e.source_id=${source.id}
        and ((n.type='database' and n.id=r.database_id) or (n.type='record' and n.parent_id=r.database_id and n.attributes->>'databaseId'=r.database_id))
        and coalesce(n.attributes->'metadata'->>'notion.id',${source.id})=${source.id}
        and not exists (select 1 from notion_migration_entries other
          join notion_migration_runs rr on rr.id=other.run_id and rr.workspace_id=r.workspace_id and rr.kind='zip'
          where other.kind='zip-binding' and other.state='confirmed' and other.destination_id=n.id and other.source_id is not null and other.source_id<>${source.id})
    )
    select n.id,n.type as kind,n.attributes->>'name' as name, n.attributes->'metadata' as origin,
      case when access.full_access then 'normal' else 'shared' end as mode,
      case when n.type='page' then n.id when n.type='database' then n.parent_id else parent.parent_id end as "pageId",
      case when n.type='record' then n.parent_id else null end as "databaseId"
    from candidates c join nodes n on n.id=c.id and n.workspace_id=${workspace.id}
    left join nodes parent on parent.id=n.parent_id and parent.workspace_id=n.workspace_id
    cross join lateral (
      with recursive ancestors(id,parent_id,kind,share_path) as (
        select n.id,n.parent_id,n.type,true
        union
        select p.id,p.parent_id,p.type,a.share_path and ((a.kind='record' and p.type='database') or (a.kind='database' and p.type='page') or (a.kind='page' and p.type='page'))
        from ancestors a join nodes p on p.id=a.parent_id and p.workspace_id=n.workspace_id and p.root_id=n.root_id
          and (p.parent_id is null or p.attributes->>'parentId'=p.parent_id)
      )
      select exists(select 1 from ancestors where id=any(${scope.rootIds}::varchar[]) and id=n.root_id) as full_access,
        exists(select 1 from ancestors a where a.kind='page' and a.share_path and
          (a.id=any(${scope.groupPageIds}::varchar[]) or exists(select 1 from page_shares s where s.page_id=a.id and s.viewer_id=${workspace.user.id}))) as shared_access,
        exists(select 1 from ancestors a join nodes root on root.id=a.id where a.id=n.root_id and root.parent_id is null and root.id=root.root_id and root.type in ('space','chat')) as valid_root
    ) access
    where not exists (select 1 from notion_migration_entries conflict join notion_migration_runs cr on cr.id=conflict.run_id and cr.workspace_id=n.workspace_id and cr.kind='zip' where conflict.kind='zip-binding' and conflict.state='confirmed' and conflict.destination_id=n.id and conflict.source_id is not null and conflict.source_id<>${source.id})
      and n.type in ('page','database','record') and n.attributes->>'type'=n.type and n.attributes->>'parentId'=n.parent_id
      and access.valid_root and (
        access.full_access or access.shared_access or ${folderSharedPageAccess(folderPageIds)}
      )
      and (n.type<>'record' or (parent.type='database' and parent.id=n.attributes->>'databaseId' and parent.root_id=n.root_id))
      and ${chatPolicyAllowsNode(sql.ref('n.id'), workspace.id)}
      ${input.after ? sql`and n.id>${input.after}` : sql``}
    order by n.id limit 26
  `.execute(trx);
    return {
      results: result.rows
        .slice(0, 25)
        .filter(
          (r) =>
            !r.origin?.['notion.url'] ||
            parseNotionSourceUrl(r.origin['notion.url'])?.id === source.id
        )
        .map(({ origin: _origin, ...r }) => r),
      nextCursor: result.rows.length > 25 ? result.rows[24]!.id : null,
    };
  });
