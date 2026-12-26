import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type SpaceCreationMutationInput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';
import { spaceCreationOutputSchema } from '@colanode/core';

export class SpaceCreationMutationHandler implements MutationHandler<SpaceCreationMutationInput> {
  constructor(private readonly app: AppService) {}

  public async handleMutation(input: SpaceCreationMutationInput) {
    const workspace = this.app.getWorkspace(input.userId);
    if (!workspace) {
      throw new MutationError(
        MutationErrorCode.WorkspaceNotFound,
        'Workspace not found.'
      );
    }
    try {
      const { change } = input;
      const { client } = workspace.account;
      const url = `v1/workspaces/${workspace.workspaceId}/space-creation`;
      const response = await (
        'mode' in change
          ? client.put(url, { retry: 0, json: change })
          : client(`${url}/people/${change.personId}`, {
              method: change.allowed ? 'PUT' : 'DELETE',
              retry: 0,
            })
      ).json();
      return spaceCreationOutputSchema.parse(response);
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
  }
}
