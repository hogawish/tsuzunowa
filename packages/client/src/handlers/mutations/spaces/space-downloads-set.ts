import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type SpaceDownloadsSetInput,
} from '@colanode/client/mutations';

export class SpaceDownloadsSetHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<SpaceDownloadsSetInput>
{
  async handleMutation(input: SpaceDownloadsSetInput) {
    const { account, workspaceId } = this.getWorkspace(input.userId);
    try {
      await account.client.put(
        `v1/workspaces/${workspaceId}/space-downloads/${encodeURIComponent(input.spaceId)}`,
        { json: { downloads: input.downloads }, retry: 0 }
      );
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
    return { success: true as const };
  }
}
