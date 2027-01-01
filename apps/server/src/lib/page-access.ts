import { extractNodeRole, type Node, type NodeRole } from '@colanode/core';
import { canReadChatNode } from '@colanode/server/lib/chat-policy';
import { fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import { getFolderSharedPageGrants } from '@colanode/server/lib/page-share-folder-scope';
import {
  getSharedPageGrants,
  resolveSharedPageRole,
} from '@colanode/server/lib/page-shares';

/** The page and everything above it, or nothing if the page is unavailable. */
export const getPageTree = async (workspaceId: string, pageId: string) => {
  if (!(await canReadChatNode(workspaceId, pageId))) return [];
  const rows = await fetchNodeTree(pageId);
  const page = rows.at(-1);
  if (
    page?.id !== pageId ||
    page.workspace_id !== workspaceId ||
    page.type !== 'page' ||
    // Something above it was deleted, and it follows in a moment.
    rows[0]!.id !== page.root_id ||
    rows.some(
      (row) => row.workspace_id !== workspaceId || row.root_id !== page.root_id
    )
  ) {
    return [];
  }
  return rows.map(mapNode);
};

/**
 * What lets this person open the page. Opening a page and reporting who can
 * open it both ask here, so the report cannot disagree with the page.
 * `role` comes from the space, `shareRole` from page shares.
 */
export const readPageAccess = async (
  tree: Node[],
  userId: string,
  groupRoles?: Record<string, NodeRole>
) => {
  const directShares = await getSharedPageGrants(tree, userId);
  const folderShares = await getFolderSharedPageGrants(tree, userId);
  return {
    role: extractNodeRole(tree, userId, groupRoles),
    directShares,
    folderShares,
    shareRole: resolveSharedPageRole([...directShares, ...folderShares]),
  };
};
