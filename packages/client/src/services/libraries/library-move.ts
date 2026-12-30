import { mapNode } from '@colanode/client/lib/mappers';
import { fetchNodeTree } from '@colanode/client/lib/utils';
import {
  MutationError,
  MutationErrorCode,
  type NodeMoveMutationInput,
  type NodeMoveMutationOutput,
} from '@colanode/client/mutations';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type { LocalNode } from '@colanode/client/types';
import {
  getSpaceChildIndex,
  type NodeAttributes,
  type SpaceAttributes,
  type SpaceMoveAudience,
  type SpaceMoveInput,
} from '@colanode/core';

const PAGE_SIZE = 40;
// A server signs what it checked. Here the same process checks again.
const APPROVAL = 'library';

const readTree = async (
  workspace: WorkspaceService,
  id: string
): Promise<LocalNode[]> => {
  const tree = await fetchNodeTree(workspace.database, id);
  if (tree[tree.length - 1]?.id !== id) {
    throw new MutationError(
      MutationErrorCode.NodeNotFound,
      'This item is no longer in the library.'
    );
  }
  return tree;
};

/** Why the move is refused. The server gives the same reasons. */
const findObstacle = (
  source: LocalNode,
  target: LocalNode[],
  { originalParentId, parentId }: SpaceMoveInput
): string | null => {
  const parent = target[target.length - 1]!;
  if (source.rootId !== parent.rootId) return 'different-space';
  if (
    !['space', 'page', 'folder'].includes(parent.type) &&
    !(parent.type === 'record' && source.type !== 'folder')
  )
    return 'unsupported-parent';
  if (source.parentId !== originalParentId) return 'parent-changed';
  if (source.parentId === parentId) return 'same-parent';
  if (target.some((node) => node.id === source.id)) return 'cycle';
  return null;
};

const countTree = async (
  { database }: WorkspaceService,
  id: string
): Promise<number> => {
  const { count } = await database
    .withRecursive('tree', (db) =>
      db
        .selectFrom('nodes')
        .select('id')
        .where('id', '=', id)
        .union(
          db
            .selectFrom('nodes')
            .innerJoin('tree', 'tree.id', 'nodes.parent_id')
            .select('nodes.id')
        )
    )
    .selectFrom('tree')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .executeTakeFirstOrThrow();
  return Number(count);
};

const listDestinations = async (
  workspace: WorkspaceService,
  {
    nodeId,
    parentId,
    cursor,
  }: Extract<NodeMoveMutationInput, { action: 'list' }>
): Promise<NodeMoveMutationOutput> => {
  const rows = await workspace.database
    .selectFrom('nodes')
    .selectAll()
    .where('parent_id', '=', parentId)
    .where('type', 'in', ['page', 'folder'])
    .where('id', '!=', nodeId)
    .where('id', '>', cursor ?? '')
    .orderBy('id')
    .limit(PAGE_SIZE + 1)
    .execute();
  return {
    action: 'list',
    list: {
      items: rows.slice(0, PAGE_SIZE).map((row) => {
        const node = mapNode(row);
        return {
          id: node.id,
          kind: node.type === 'page' ? 'page' : 'folder',
          name: 'name' in node ? (node.name ?? null) : null,
        };
      }),
      nextCursor: rows.length > PAGE_SIZE ? rows[PAGE_SIZE - 1]!.id : null,
    },
  };
};

/** Where the item goes in the order that its Space keeps. */
const findIndex = async (
  { database }: WorkspaceService,
  space: LocalNode,
  { nodeId, parentId, after }: SpaceMoveInput
): Promise<string | null | undefined> => {
  if (after === undefined || space.type !== 'space') return undefined;
  const siblings = await database
    .selectFrom('nodes')
    .select('id')
    .where('parent_id', '=', parentId)
    .execute();
  return getSpaceChildIndex(
    space.children ?? {},
    [...siblings.map(({ id }) => id), nodeId],
    nodeId,
    after
  );
};

const names = (nodes: LocalNode[]) =>
  nodes.map((node) => ('name' in node && node.name) || 'Untitled');

// Only the owner reads a library, so a move changes nothing about access.
const noChange: SpaceMoveAudience = { gains: [], loses: [], changes: [] };

const refuse = (message: string): never => {
  throw new MutationError(MutationErrorCode.PageUpdateFailed, message);
};

/**
 * Moves a page, a database or a folder within its Space. For a shared
 * workspace the server checks this, because others may see and change the same
 * pages.
 */
export const moveInLibrary = async (
  workspace: WorkspaceService,
  input: NodeMoveMutationInput
): Promise<NodeMoveMutationOutput> => {
  if (input.action === 'list') return listDestinations(workspace, input);

  const { action, candidate } = input;
  const path = await readTree(workspace, candidate.nodeId);
  const source = path[path.length - 1]!;
  const target = await readTree(workspace, candidate.parentId);
  const space = target[0]!;
  const index = await findIndex(workspace, space, candidate);
  const reason = !['page', 'database', 'folder'].includes(source.type)
    ? 'unsupported-parent'
    : (findObstacle(source, target, candidate) ??
      (index === null ? 'position-changed' : null));
  const itemCount = await countTree(workspace, source.id);

  if (action === 'preview') {
    if (reason) return { action, result: { status: 'blocked', reason } };
    const [spaceName] = names([space]);
    return {
      action,
      result: {
        status: 'ready',
        approval: APPROVAL,
        itemCount,
        fromSpace: spaceName!,
        toSpace: spaceName!,
        from: names(path.slice(0, -1)),
        to: names(target),
        isSameSpace: true,
        invitedAbove: 0,
        shares: { people: 0, groups: 0, invitations: 0 },
        audience: { keep: noChange, remove: noChange },
      },
    };
  }

  if (reason)
    refuse('Something changed since you reviewed this move. Review it again.');
  const moved = await workspace.nodes.updateNode<NodeAttributes>(
    source.id,
    (attributes) =>
      ({ ...attributes, parentId: candidate.parentId }) as NodeAttributes,
    { moves: true }
  );
  if (moved !== 'success')
    refuse('This item could not be moved. Please try again.');
  if (index) {
    const placed = await workspace.nodes.updateNode<SpaceAttributes>(
      space.id,
      (attributes) => ({
        ...attributes,
        children: {
          ...attributes.children,
          [source.id]: {
            ...attributes.children?.[source.id],
            id: source.id,
            index,
          },
        },
      })
    );
    if (placed !== 'success')
      refuse('The item was moved, but its place there could not be saved.');
  }
  return { action, result: { status: 'applied', itemCount } };
};
