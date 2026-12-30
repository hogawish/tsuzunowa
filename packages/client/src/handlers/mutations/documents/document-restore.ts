import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type DocumentRestoreMutationInput,
  type DocumentRestoreMutationOutput,
} from '@colanode/client/mutations';

export class DocumentRestoreMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<DocumentRestoreMutationInput>
{
  async handleMutation({
    userId,
    nodeId,
    range,
  }: DocumentRestoreMutationInput): Promise<DocumentRestoreMutationOutput> {
    const workspace = this.getWorkspace(userId);
    try {
      return await workspace.account.client
        .post(
          `v1/workspaces/${workspace.workspaceId}/change-history/${encodeURIComponent(nodeId)}/body/restore`,
          { json: range, retry: 0 }
        )
        .json<DocumentRestoreMutationOutput>();
    } catch (error) {
      const parsed = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, parsed.message);
    }
  }
}
