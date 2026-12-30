import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type NodeArchiveMutationInput,
  type NodeArchiveMutationOutput,
} from '@colanode/client/mutations';
import {
  nodeArchivePreviewSchema,
  nodeArchiveResultSchema,
} from '@colanode/core';

export class NodeArchiveMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<NodeArchiveMutationInput>
{
  async handleMutation(
    input: NodeArchiveMutationInput
  ): Promise<NodeArchiveMutationOutput> {
    const workspace = this.getWorkspace(input.userId);
    if (input.action === 'open')
      return {
        action: input.action,
        status: await workspace.archives.open(input.nodeId),
      };

    const base = `v1/workspaces/${workspace.workspaceId}/node-archives`;
    const { client } = workspace.account;
    try {
      if (input.action === 'preview') {
        const response = await client
          .post(`${base}/preview`, { retry: 0, json: { nodeId: input.nodeId } })
          .json();
        return {
          action: input.action,
          result: nodeArchivePreviewSchema.parse(response),
        };
      }
      const response = await client
        .post(`${base}/apply`, {
          retry: 0,
          // Restoring renews the history of all it holds, in one go.
          timeout: 120_000,
          json: { nodeId: input.nodeId, archived: input.archived },
        })
        .json();
      return {
        action: input.action,
        result: nodeArchiveResultSchema.parse(response),
      };
    } catch (error) {
      const parsed = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, parsed.message);
    }
  }
}
