import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import { MutationError, MutationErrorCode } from '@colanode/client/mutations';
import type { ContentReviewMutationInput } from '@colanode/client/mutations/nodes/content-review';
import type { ContentReviewResponse } from '@colanode/core';

export class ContentReviewMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<ContentReviewMutationInput>
{
  async handleMutation(input: ContentReviewMutationInput) {
    const workspace = this.getWorkspace(input.userId);
    const client = workspace.account.client;
    const path = `v1/workspaces/${workspace.workspaceId}/content-reviews/${encodeURIComponent(input.nodeId)}`;
    try {
      return await (
        input.operation.action === 'list'
          ? client.get(path, { retry: 0 })
          : client.post(path, { json: input.operation, retry: 0 })
      ).json<ContentReviewResponse>();
    } catch (e) {
      const error = await parseApiError(e);
      throw new MutationError(MutationErrorCode.ApiError, error.message);
    }
  }
}
