import {
  extractNodeRole,
  hasNodeRole,
  type Node,
  type NodeRole,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { AgentScopes } from '@colanode/server/lib/agent-keys';
import { canReadChatNode } from '@colanode/server/lib/chat-policy';
import {
  canDownloadFile,
  type FileReader,
  readSpaceDownloads,
} from '@colanode/server/lib/file-downloads';
import { getUserSpaceGroupRoles } from '@colanode/server/lib/groups';
import { mapNode } from '@colanode/server/lib/nodes';
import { canReadExportTree } from '@colanode/server/lib/page-export';
import { createTurns, inTurns } from '@colanode/server/lib/static-site/turns';

/** Whoever an export is made for, and what may be in it. */
export type SiteReader = {
  canRead: (tree: Node[]) => Promise<boolean>;
  /**
   * Whether an attachment that this reader can see may leave the app. This is
   * the one place that decides it, for people and for keys, when an export is
   * written and each time that it is fetched.
   */
  canTakeFile: (file: TakenFile) => Promise<boolean>;
  /** Whether the names of people may be in the export. */
  seesPeople: boolean;
};

/** What a space allows is looked up once for each export and each fetch. */
const takesFiles = (reader: FileReader): SiteReader['canTakeFile'] => {
  const limits = new Map<string, ReturnType<typeof readSpaceDownloads>>();
  const readLimit = (spaceId: string) => {
    const limit = limits.get(spaceId) ?? readSpaceDownloads(spaceId);
    limits.set(spaceId, limit);
    return limit;
  };
  return ({ tree, createdBy }) =>
    canDownloadFile(
      { tree, upload: { created_by: createdBy }, reader },
      readLimit
    );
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
    canTakeFile: takesFiles({ id: userId, groupRoles }),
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
  canTakeFile: takesFiles(user),
  seesPeople: true,
});

/** An attachment, as whoever decides about it needs it. */
export type TakenFile = {
  /** The file and everything above it. */
  tree: Node[];
  /** Null once the file itself is gone. */
  createdBy: string | null;
};

const LOOKUP_BATCH = 1000;
const MAX_DEPTH = 256;

/** Everything in an archive, and where it was when that was written. */
export type SiteContents = {
  ids: string[];
  /** Attachments whose bytes are in it. */
  fileIds: string[];
  /** What was above each of them, up to the space. */
  parents: Record<string, string>;
};

/**
 * Whether everything in an archive is still open to its reader.
 *
 * Something that was deleted since then has no access of its own any more. It
 * counts as readable while the closest thing above it that is left is.
 */
export const canStillRead = async (
  reader: SiteReader,
  workspaceId: string,
  { ids, fileIds, parents }: SiteContents
): Promise<boolean> => {
  const turns = createTurns();
  const nodes = new Map<string, Node>();
  const authors = new Map<string, string | null>();
  const known = new Set<string>();
  let missing = [...new Set([...ids, ...fileIds])];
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
      for (const row of rows) {
        nodes.set(row.id, mapNode(row));
        authors.set(row.id, row.created_by);
        if (row.parent_id) above.add(row.parent_id);
      }
      for (const id of part) {
        known.add(id);
        if (!nodes.has(id) && parents[id]) above.add(parents[id]);
      }
    }
    missing = [...above].filter((id) => !known.has(id));
  }

  /** The way down to it, or to what is left above it. */
  const treeOf = (id: string): Node[] => {
    let at: string | undefined = id;
    for (let depth = 0; at && !nodes.has(at); at = parents[at])
      if (++depth > MAX_DEPTH) return [];
    const tree: Node[] = [];
    for (let node = nodes.get(at ?? ''); node; ) {
      if (tree.length >= MAX_DEPTH) return [];
      tree.unshift(node);
      const parentId: string | null =
        'parentId' in node ? (node.parentId ?? null) : null;
      node = parentId && parentId !== node.id ? nodes.get(parentId) : undefined;
    }
    return tree;
  };
  const isReadable = async (tree: Node[]) => {
    const last = tree.at(-1);
    if (!last) return false;
    if (
      tree.some(({ type }) => type === 'chat' || type === 'channel') &&
      !(await canReadChatNode(workspaceId, last.id))
    )
      return false;
    return reader.canRead(tree);
  };
  for await (const id of inTurns(ids, turns))
    if (!(await isReadable(treeOf(id)))) return false;
  for await (const id of inTurns(fileIds, turns)) {
    const tree = treeOf(id);
    if (
      !(await isReadable(tree)) ||
      !(await reader.canTakeFile({ tree, createdBy: authors.get(id) ?? null }))
    )
      return false;
  }
  return true;
};
