import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import { MutationError, MutationErrorCode } from '@colanode/client/mutations';
import type {
  GroupManageMutationInput,
  GroupManageMutationOutput,
} from '@colanode/client/mutations/groups';

export class GroupManageMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<GroupManageMutationInput>
{
  async handleMutation(
    input: GroupManageMutationInput
  ): Promise<GroupManageMutationOutput> {
    const workspace = this.getWorkspace(input.userId);
    const { type: _type, userId: _userId, ...action } = input;
    try {
      return await workspace.account.client
        .post(`v1/workspaces/${workspace.workspaceId}/groups/manage`, {
          json: action,
        })
        .json<GroupManageMutationOutput>();
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
  }
}
