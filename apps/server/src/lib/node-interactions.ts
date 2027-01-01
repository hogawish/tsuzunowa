import {
  extractNodeRole,
  hasNodeRole,
  NodeInteractionOpenedMutation,
  NodeInteractionSeenMutation,
  MutationStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { eventBus } from '@colanode/server/lib/event-bus';
import { mapNode } from '@colanode/server/lib/nodes';
import { WorkspaceContext } from '@colanode/server/types/api';

export const markNodeAsSeen = async (
  workspace: WorkspaceContext,
  mutation: NodeInteractionSeenMutation
): Promise<MutationStatus> => {
  const node = await database
    .selectFrom('nodes')
    .select(['id', 'root_id', 'workspace_id'])
    .where('id', '=', mutation.data.nodeId)
    .executeTakeFirst();

  if (!node) {
    return MutationStatus.NOT_FOUND;
  }

  const root = await database
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', node.root_id)
    .executeTakeFirst();

  if (!root) {
    return MutationStatus.NOT_FOUND;
  }

  const rootNode = mapNode(root);
  const role = extractNodeRole(
    rootNode,
    workspace.user.id,
    workspace.user.groupRoles
  );
  if (!role || !hasNodeRole(role, 'viewer')) {
    return MutationStatus.FORBIDDEN;
  }

  const at = new Date(mutation.data.seenAt);
  const createdInteraction = await database
    .insertInto('node_interactions')
    .returningAll()
    .values({
      node_id: mutation.data.nodeId,
      collaborator_id: workspace.user.id,
      first_seen_at: at,
      last_seen_at: at,
      root_id: root.id,
      workspace_id: root.workspace_id,
    })
    .onConflict((b) =>
      b
        .columns(['node_id', 'collaborator_id'])
        .doUpdateSet((eb) => ({
          last_seen_at: at,
          first_seen_at: eb.fn.coalesce(
            'node_interactions.first_seen_at',
            'excluded.first_seen_at'
          ),
        }))
        .where((eb) =>
          eb.or([
            eb('node_interactions.last_seen_at', 'is', null),
            eb('node_interactions.last_seen_at', '<', at),
          ])
        )
    )
    .executeTakeFirst();

  if (!createdInteraction) {
    return MutationStatus.OK;
  }

  eventBus.publish({
    type: 'node.interaction.updated',
    nodeId: createdInteraction.node_id,
    collaboratorId: createdInteraction.collaborator_id,
    rootId: createdInteraction.root_id,
    workspaceId: createdInteraction.workspace_id,
  });

  return MutationStatus.OK;
};

export const markNodeAsOpened = async (
  workspace: WorkspaceContext,
  mutation: NodeInteractionOpenedMutation
): Promise<MutationStatus> => {
  const node = await database
    .selectFrom('nodes')
    .select(['id', 'root_id', 'workspace_id'])
    .where('id', '=', mutation.data.nodeId)
    .executeTakeFirst();

  if (!node) {
    return MutationStatus.NOT_FOUND;
  }

  const root = await database
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', node.root_id)
    .executeTakeFirst();

  if (!root) {
    return MutationStatus.NOT_FOUND;
  }

  const rootNode = mapNode(root);
  const role = extractNodeRole(
    rootNode,
    workspace.user.id,
    workspace.user.groupRoles
  );
  if (!role || !hasNodeRole(role, 'viewer')) {
    return MutationStatus.FORBIDDEN;
  }

  const at = new Date(mutation.data.openedAt);
  const createdInteraction = await database
    .insertInto('node_interactions')
    .returningAll()
    .values({
      node_id: mutation.data.nodeId,
      collaborator_id: workspace.user.id,
      first_opened_at: at,
      last_opened_at: at,
      root_id: root.id,
      workspace_id: root.workspace_id,
    })
    .onConflict((b) =>
      b
        .columns(['node_id', 'collaborator_id'])
        .doUpdateSet((eb) => ({
          last_opened_at: at,
          first_opened_at: eb.fn.coalesce(
            'node_interactions.first_opened_at',
            'excluded.first_opened_at'
          ),
        }))
        .where((eb) =>
          eb.or([
            eb('node_interactions.last_opened_at', 'is', null),
            eb('node_interactions.last_opened_at', '<', at),
          ])
        )
    )
    .executeTakeFirst();

  if (!createdInteraction) {
    return MutationStatus.OK;
  }

  eventBus.publish({
    type: 'node.interaction.updated',
    nodeId: createdInteraction.node_id,
    collaboratorId: createdInteraction.collaborator_id,
    rootId: createdInteraction.root_id,
    workspaceId: createdInteraction.workspace_id,
  });

  return MutationStatus.OK;
};
