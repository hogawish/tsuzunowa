import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type NodeMoveMutationInput,
  type NodeMoveMutationOutput,
} from '@colanode/client/mutations';
import { browseListSchema } from '@colanode/client/queries/workspaces/workspace-browse';
import { spaceMovePreviewSchema, spaceMoveResultSchema } from '@colanode/core';

export class NodeMoveMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<NodeMoveMutationInput>
{
  async handleMutation(
    input: NodeMoveMutationInput
  ): Promise<NodeMoveMutationOutput> {
    const workspace = this.getWorkspace(input.userId);
    const moved = workspace.nodes.moveHere(input);
    if (moved) return moved;
    const client = workspace.account.client;
    const base = `v1/workspaces/${workspace.workspaceId}`;
    try {
      if (input.action === 'list') {
        const response = await client
          .get(base + '/notion-repairs/followup/move-destinations', {
            retry: 0,
            searchParams: {
              nodeId: input.nodeId,
              parentId: input.parentId,
              ...(input.cursor && { cursor: input.cursor }),
            },
          })
          .json();
        return { action: 'list', list: browseListSchema.parse(response) };
      }
      if (input.action === 'preview') {
        const response = await client
          .post(base + '/space-moves/preview', {
            retry: 0,
            json: input.candidate,
          })
          .json();
        return {
          action: input.action,
          result: spaceMovePreviewSchema.parse(response),
        };
      }
      const response = await client
        .post(base + '/space-moves/apply', {
          retry: 0,
          // A page can hold thousands of rows, all moved in one go.
          timeout: 120_000,
          json: {
            candidate: input.candidate,
            shares: input.shares,
            approval: input.approval,
          },
        })
        .json();
      return {
        action: input.action,
        result: spaceMoveResultSchema.parse(response),
      };
    } catch (error) {
      const parsed = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, parsed.message);
    }
  }
}
