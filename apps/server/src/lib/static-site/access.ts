import {
  extractNodeRole,
  hasNodeRole,
  type Node,
  type NodeRole,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { AgentScopes } from '@colanode/server/lib/agent-keys';
import { canReadChatNode } from '@colanode/server/lib/chat-policy';
import { getUserSpaceGroupRoles } from '@colanode/server/lib/groups';
import { mapNode } from '@colanode/server/lib/nodes';
import { canReadExportTree } from '@colanode/server/lib/page-export';

/** Whoever an export is made for, and what may be in it. */
export type SiteReader = {
  canRead: (tree: Node[]) => Promise<boolean>;
  /** Whether the names of people may be in the export. */
  seesPeople: boolean;
};

/** A signed-in person: whatever is open to them, page by page. */
export const readAsPerson = async (
  workspaceId: string,
  userId: string
): Promise<SiteReader> => {
  const groupRoles = await getUserSpaceGroupRoles(workspaceId, userId);
  return {
    canRead: async (tree) =>
      extractNodeRole(tree, userId, groupRoles) !== null ||
      (await canReadExportTree(tree, userId)),
    seesPeople: true,
  };
};

/**
 * An Agent key: only what is in its Spaces, and of that what its account may
 * read through the Space. The same rule as `authorizedAgentTree`.
 */
export const readAsAgent = (
  { user }: { user: { id: string; groupRoles?: Record<string, NodeRole> } },
  scopes: AgentScopes
): SiteReader => ({
  canRead: async (tree) => {
    const space = tree[0];
    if (space?.type !== 'space' || !Object.hasOwn(scopes, space.id))
      return false;
    return [space, tree].every((path) => {
      const role = extractNodeRole(path, user.id, user.groupRoles);
      return role !== null && hasNodeRole(role, 'viewer');
    });
  },
  // The Agent API gives the ids of people and never their names.
  seesPeople: false,
});

const LOOKUP_BATCH = 1000;
const MAX_DEPTH = 256;

/**
 * Whether all of these can still be read. One that is gone cannot, because
 * nobody can tell any more who was allowed to read it.
 */
export const canStillRead = async (
  reader: SiteReader,
  workspaceId: string,
  ids: string[]
): Promise<boolean> => {
  const nodes = new Map<string, Node>();
  let missing = [...new Set(ids)];
  while (missing.length) {
    const above = new Set<string>();
    for (let start = 0; start < missing.length; start += LOOKUP_BATCH) {
      const part = missing.slice(start, start + LOOKUP_BATCH);
      const rows = await database
        .selectFrom('nodes')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('id', 'in', part)
        .execute();
      if (rows.length !== part.length) return false;
      for (const row of rows) {
        nodes.set(row.id, mapNode(row));
        if (row.parent_id) above.add(row.parent_id);
      }
    }
    missing = [...above].filter((id) => !nodes.has(id));
  }
  for (const id of ids) {
    const tree: Node[] = [];
    for (let at = nodes.get(id); at; ) {
      if (tree.length >= MAX_DEPTH) return false;
      tree.unshift(at);
      const parentId: string | null =
        'parentId' in at ? (at.parentId ?? null) : null;
      at = parentId && parentId !== at.id ? nodes.get(parentId) : undefined;
    }
    if (
      tree.some(({ type }) => type === 'chat' || type === 'channel') &&
      !(await canReadChatNode(workspaceId, id))
    )
      return false;
    if (!(await reader.canRead(tree))) return false;
  }
  return true;
};
