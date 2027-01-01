import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  SyncMutationResult,
  MutationStatus,
  Mutation,
  syncMutationsInputSchema,
  ApiErrorCode,
  WorkspaceStatus,
} from '@colanode/core';
import { canReadChatNode } from '@colanode/server/lib/chat-policy';
import { updateDocumentFromMutation } from '@colanode/server/lib/documents';
import { getUserGrantRoles } from '@colanode/server/lib/groups';
import { createLogger } from '@colanode/server/lib/logger';
import {
  NodeCreateTiming,
  nodeTiming,
  nodeTimingEnabled,
} from '@colanode/server/lib/node-create-timing';
import {
  markNodeAsOpened,
  markNodeAsSeen,
} from '@colanode/server/lib/node-interactions';
import {
  createNodeReaction,
  deleteNodeReaction,
} from '@colanode/server/lib/node-reactions';
import {
  createNodeFromMutation,
  fetchNode,
  updateNodeFromMutation,
  updateNodeReadAhead,
  deleteNodeFromMutation,
} from '@colanode/server/lib/nodes';
import { NodesAhead } from '@colanode/server/lib/nodes-ahead';
import { readMoveAllowance } from '@colanode/server/lib/workspace-moves';
import { WorkspaceContext } from '@colanode/server/types/api';

const timingLogger = nodeTimingEnabled
  ? createLogger('server:node-create')
  : undefined;

// Somebody who leaves a group should not go on for the rest of a long request.
const MUTATIONS_WITH_SAME_ROLES = 50;

export const mutationsSyncRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.route({
    method: 'POST',
    url: '/',
    schema: {
      body: syncMutationsInputSchema,
    },
    config: { deferWorkspaceGroupRoles: true },
    handler: async (request, reply) => {
      const input = request.body;
      const workspace = request.workspace;

      if (workspace.status === WorkspaceStatus.Readonly) {
        return reply.code(403).send({
          code: ApiErrorCode.WorkspaceReadonly,
          message: 'Workspace is readonly and you cannot make any changes.',
        });
      }

      const timing =
        timingLogger &&
        input.mutations.length > 0 &&
        input.mutations.every((m) => m.type === 'node.create')
          ? new NodeCreateTiming()
          : undefined;
      const started = timing ? performance.now() : 0;
      // Document edits reload the actor's roles when they leave the per-document
      // queue. The other mutations still need the batch's original group roles.
      const needsGroupRoles = input.mutations.some(
        (mutation) => mutation.type !== 'document.update'
      );
      if (needsGroupRoles) {
        workspace.user.groupRoles = await getUserGrantRoles(
          workspace.id,
          workspace.user.id
        );
        timing?.record('groupRoles', performance.now() - started);
      }

      if (
        workspace.status === WorkspaceStatus.Moving &&
        input.mutations.some((mutation) => mutation.type === 'node.create')
      )
        workspace.moveAllowance = await readMoveAllowance(workspace.id);

      const ahead = new NodesAhead(workspace.id, input.mutations);
      const results: SyncMutationResult[] = [];
      let withSameRoles = 0;
      for (const mutation of input.mutations) {
        try {
          if (needsGroupRoles && withSameRoles === MUTATIONS_WITH_SAME_ROLES) {
            workspace.user.groupRoles = await getUserGrantRoles(
              workspace.id,
              workspace.user.id
            );
            withSameRoles = 0;
          }
          withSameRoles++;
          const status = timing
            ? await nodeTiming.run(
                timing,
                handleMutation,
                workspace,
                mutation,
                ahead
              )
            : await handleMutation(workspace, mutation, ahead);
          results.push({
            id: mutation.id,
            status: status,
          });
        } catch {
          results.push({
            id: mutation.id,
            status: MutationStatus.INTERNAL_SERVER_ERROR,
          });
        }
      }

      if (timing) {
        timingLogger?.info({
          event: 'node-create-timing',
          batchMs: performance.now() - started,
          attempted: results.length,
          created: results.filter((r) => r.status === MutationStatus.CREATED)
            .length,
          existing: results.filter((r) => r.status === MutationStatus.OK)
            .length,
          stages: timing.stages,
        });
      }
      return { results };
    },
  });

  done();
};

const handleMutation = async (
  workspace: WorkspaceContext,
  mutation: Mutation,
  ahead: NodesAhead
): Promise<MutationStatus> => {
  if (mutation.type === 'node.create') {
    return await createNodeFromMutation(workspace, mutation.data);
  }
  if (mutation.type === 'node.update') {
    const known = await ahead.next(mutation.data.nodeId);
    ahead.markSaved(mutation.data.nodeId);
    if (known && (await updateNodeReadAhead(workspace, mutation.data, known)))
      return MutationStatus.OK;
  }
  const nodeId =
    mutation.type === 'document.update'
      ? mutation.data.documentId
      : mutation.data.nodeId;
  const node = await fetchNode(nodeId);
  if (node && node.workspace_id !== workspace.id) {
    return MutationStatus.NOT_FOUND;
  }
  // What was deleted can still take an edit in, and is looked at there.
  const isLateEdit =
    !node &&
    (mutation.type === 'node.update' || mutation.type === 'document.update');
  if (!isLateEdit && !(await canReadChatNode(workspace.id, nodeId))) {
    return MutationStatus.FORBIDDEN;
  }
  if (mutation.type === 'node.update') {
    return await updateNodeFromMutation(workspace, mutation.data);
  } else if (mutation.type === 'node.delete') {
    return await deleteNodeFromMutation(workspace, mutation.data);
  } else if (mutation.type === 'node.reaction.create') {
    return await createNodeReaction(workspace, mutation);
  } else if (mutation.type === 'node.reaction.delete') {
    return await deleteNodeReaction(workspace, mutation);
  } else if (mutation.type === 'node.interaction.seen') {
    return await markNodeAsSeen(workspace, mutation);
  } else if (mutation.type === 'node.interaction.opened') {
    return await markNodeAsOpened(workspace, mutation);
  } else if (mutation.type === 'document.update') {
    return await updateDocumentFromMutation(workspace, mutation.data);
  } else {
    return MutationStatus.METHOD_NOT_ALLOWED;
  }
};
