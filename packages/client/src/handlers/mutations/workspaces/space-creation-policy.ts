import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type SpaceCreationPolicyMutationInput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';
import { spaceCreationPolicyOutputSchema } from '@colanode/core';

export class SpaceCreationPolicyMutationHandler implements MutationHandler<SpaceCreationPolicyMutationInput> {
  constructor(private readonly app: AppService) {}

  public async handleMutation(input: SpaceCreationPolicyMutationInput) {
    const workspace = this.app.getWorkspace(input.userId);
    if (!workspace) {
      throw new MutationError(
        MutationErrorCode.WorkspaceNotFound,
        'Workspace not found.'
      );
    }
    try {
      const response = await workspace.account.client
        .put(`v1/workspaces/${workspace.workspaceId}/space-creation-policy`, {
          retry: 0,
          json: { adminsOnly: input.adminsOnly },
        })
        .json();
      return spaceCreationPolicyOutputSchema.parse(response);
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
  }
}
