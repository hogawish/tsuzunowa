import { mapNode } from '@colanode/client/lib/mappers';
import { fetchNodeTree } from '@colanode/client/lib/utils';
import {
  MutationError,
  MutationErrorCode,
  type NodeMoveCandidate,
  type NodeMoveMutationInput,
  type NodeMoveMutationOutput,
} from '@colanode/client/mutations';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type { LocalNode } from '@colanode/client/types';
import {
  type NodeAttributes,
  type NotionRepairFollowupResult,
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
  { originalParentId }: NodeMoveCandidate
): string | null => {
  const parent = target[target.length - 1]!;
  if (source.rootId !== parent.rootId) return 'different-space';
  if (!['space', 'page', 'folder', 'record'].includes(parent.type))
    return 'unsupported-parent';
  if (target.some((node) => node.id === source.id)) return 'cycle';
  if (source.parentId !== originalParentId) return 'parent-changed';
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

/**
 * Moves a page or a database within its Space. For a shared workspace the
 * server checks this, because others may see and change the same pages.
 */
export const moveInLibrary = async (
  workspace: WorkspaceService,
  input: NodeMoveMutationInput
): Promise<NodeMoveMutationOutput> => {
  if (input.action === 'list') return listDestinations(workspace, input);

  const { action, candidate } = input;
  const answer = (
    status: NotionRepairFollowupResult['status'],
    details: NotionRepairFollowupResult['details'] = {}
  ): NodeMoveMutationOutput => ({
    action,
    result: {
      status,
      operationId: APPROVAL,
      candidate,
      details,
      ...(status === 'ready' && { approval: APPROVAL }),
    },
  });

  const source = (await readTree(workspace, candidate.nodeId)).pop()!;
  const target = await readTree(workspace, candidate.parentId);
  if (source.type !== 'page' && source.type !== 'database')
    return answer('blocked', { reason: 'unsupported-parent' });
  if (source.parentId === candidate.parentId) return answer('already-applied');
  const reason = findObstacle(source, target, candidate);
  if (reason) return answer('blocked', { reason });
  if (action === 'preview') {
    return answer('ready', {
      subtreeCount: await countTree(workspace, source.id),
    });
  }

  const result = await workspace.nodes.updateNode<NodeAttributes>(
    source.id,
    (attributes) =>
      ({ ...attributes, parentId: candidate.parentId }) as NodeAttributes,
    { moves: true }
  );
  if (result !== 'success') {
    throw new MutationError(
      MutationErrorCode.PageUpdateFailed,
      'This item could not be moved. Please try again.'
    );
  }
  return answer('applied');
};
