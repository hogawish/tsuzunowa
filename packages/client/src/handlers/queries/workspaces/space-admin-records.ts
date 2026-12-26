import { HTTPError } from 'ky';

import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import type { QueryHandler } from '@colanode/client/lib/types';
import type { SpaceAdminRecordsQueryInput } from '@colanode/client/queries';
import type { SpaceAdminRecord } from '@colanode/core';

export class SpaceAdminRecordsQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<SpaceAdminRecordsQueryInput>
{
  public async handleQuery({ userId, spaceId }: SpaceAdminRecordsQueryInput) {
    const workspace = this.getWorkspace(userId);
    try {
      const { records } = await workspace.account.client
        .get(
          `v1/workspaces/${workspace.workspaceId}/space-admins/${encodeURIComponent(spaceId)}`,
          { retry: 0, timeout: 15_000 }
        )
        .json<{ records: SpaceAdminRecord[] }>();
      return records;
    } catch (error) {
      if (
        error instanceof HTTPError &&
        [403, 404].includes(error.response.status)
      )
        return null;
      throw error;
    }
  }

  public async checkForChanges() {
    return { hasChanges: false };
  }
}
