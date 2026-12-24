import { sql, type Transaction } from 'kysely';

import type { DatabaseSchema } from '@colanode/server/data/schema';

export const getFolderSharePageIds = async (
  db: Transaction<DatabaseSchema>,
  workspaceId: string,
  userId: string,
  groupPageIds: readonly string[]
) => {
  const individual = await db
    .selectFrom('page_shares as share')
    .innerJoin('nodes as page', 'page.id', 'share.page_id')
    .select('share.page_id')
    .where('share.viewer_id', '=', userId)
    .where('page.workspace_id', '=', workspaceId)
    .where('page.type', '=', 'page')
    .where('share.include_folder_descendants', '=', true)
    .execute();
  return [
    ...new Set([...groupPageIds, ...individual.map((row) => row.page_id)]),
  ];
};

// Correlates against a candidate node aliased as n, after the candidate has
// been scoped to the workspace. Only pages may derive this kind of access.
export const folderSharedPageAccess = (pageIds: readonly string[]) =>
  pageIds.length
    ? sql<boolean>`exists (
        with recursive folder_ancestors(id, parent_id, kind, page_path, crossed_folder) as (
          select n.id, n.parent_id, n.type, true, false
          where n.type = 'page' and n.attributes->>'type' = 'page'
            and n.attributes->>'parentId' = n.parent_id
          union
          select p.id, p.parent_id, p.type,
            a.page_path and p.type in ('page', 'folder'),
            a.crossed_folder or p.type = 'folder'
          from folder_ancestors a
          join public.nodes p on p.id = a.parent_id
          where p.workspace_id = n.workspace_id and p.root_id = n.root_id
            and p.attributes->>'type' = p.type
            and (p.parent_id is null or p.attributes->>'parentId' = p.parent_id)
        )
        select 1 from folder_ancestors a
        where a.kind = 'page' and a.page_path and a.crossed_folder
          and a.id = any(${pageIds}::varchar[])
          and exists (
            select 1 from folder_ancestors root
            where root.id = n.root_id and root.kind = 'space' and root.parent_id is null
          )
      )`
    : sql<boolean>`false`;
