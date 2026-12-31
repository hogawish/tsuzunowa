import { HTTPError } from 'ky';
import { z } from 'zod/v4';

import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import type { QueryHandler } from '@colanode/client/lib/types';
import type { CreationCapabilityQueryInput } from '@colanode/client/queries';
import { workspaceMovePermissionSchema } from '@colanode/core';

const workspaceOutput = z.object({
  createWorkspace: z.boolean(),
  manageWorkspaceCreation: z.boolean().optional(),
  requestWorkspace: z.boolean().optional(),
  moveWorkspace: workspaceMovePermissionSchema.optional(),
  personalWorkspace: z
    .object({
      used: z.int().nonnegative(),
      limit: z.int().nonnegative(),
    })
    .optional(),
});
const spaceOutput = z.object({ createSpace: z.boolean() });

export class CreationCapabilityQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<CreationCapabilityQueryInput>
{
  public async handleQuery({
    accountId,
    userId,
    management,
    detail,
  }: CreationCapabilityQueryInput) {
    // Nobody else decides what may be made in a workspace on this device only.
    if (userId && this.app.getWorkspace(userId)?.holdsEverything) return true;
    const account = this.app.getAccount(accountId);
    if (!account) return false;
    try {
      const options = { retry: 0, timeout: 5000 };
      if (!userId) {
        const result = await account.client
          .get('v1/accounts/creation-capabilities', options)
          .json();
        const capability = workspaceOutput.parse(result);
        if (management) return capability.manageWorkspaceCreation === true;
        return detail ? capability : capability.createWorkspace;
      }
      const workspace = this.getWorkspace(userId);
      if (workspace.account.id !== accountId) return false;
      const result = await account.client
        .get(
          `v1/workspaces/${workspace.workspaceId}/creation-capabilities`,
          options
        )
        .json();
      return spaceOutput.parse(result).createSpace;
    } catch (error) {
      // Older servers do not implement this read. They use the legacy gates.
      if (error instanceof HTTPError && error.response.status === 404)
        return !management;
      throw error;
    }
  }

  public async checkForChanges() {
    return { hasChanges: false };
  }
}
