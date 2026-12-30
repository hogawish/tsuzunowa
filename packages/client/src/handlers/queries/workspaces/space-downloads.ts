import { HTTPError } from 'ky';

import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import type { QueryHandler } from '@colanode/client/lib/types';
import type { SpaceDownloadsQueryInput } from '@colanode/client/queries';
import type { SpaceDownloadsSettings } from '@colanode/core';

export class SpaceDownloadsQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<SpaceDownloadsQueryInput>
{
  public async handleQuery({ userId, spaceId }: SpaceDownloadsQueryInput) {
    const workspace = this.getWorkspace(userId);
    try {
      return await workspace.account.client
        .get(
          `v1/workspaces/${workspace.workspaceId}/space-downloads/${encodeURIComponent(spaceId)}`,
          { retry: 0, timeout: 15_000 }
        )
        .json<SpaceDownloadsSettings>();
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
