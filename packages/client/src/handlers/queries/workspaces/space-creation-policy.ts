import { HTTPError } from 'ky';

import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import type { QueryHandler } from '@colanode/client/lib/types';
import type { SpaceCreationPolicyQueryInput } from '@colanode/client/queries';
import { spaceCreationPolicyOutputSchema } from '@colanode/core';

export class SpaceCreationPolicyQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<SpaceCreationPolicyQueryInput>
{
  public async handleQuery({ userId }: SpaceCreationPolicyQueryInput) {
    const workspace = this.getWorkspace(userId);
    try {
      const response = await workspace.account.client
        .get(`v1/workspaces/${workspace.workspaceId}/space-creation-policy`, {
          retry: 0,
          timeout: 5000,
        })
        .json();
      return spaceCreationPolicyOutputSchema.parse(response);
    } catch (error) {
      if (
        error instanceof HTTPError &&
        [403, 404].includes(error.response.status)
      ) {
        return null;
      }
      throw error;
    }
  }

  public async checkForChanges() {
    return { hasChanges: false };
  }
}
