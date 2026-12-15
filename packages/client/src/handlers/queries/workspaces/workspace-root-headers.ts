import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import type { QueryHandler } from '@colanode/client/lib/types';
import type {
  WorkspaceRootHeadersQueryInput,
  WorkspaceRootHeadersResult,
} from '@colanode/client/queries';
import { workspaceRootHeadersSchema } from '@colanode/core';

// One explicit read per page. Headers are never full nodes or a sync checkpoint.
export class WorkspaceRootHeadersQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<WorkspaceRootHeadersQueryInput>
{
  async handleQuery({
    userId,
    cursor,
  }: WorkspaceRootHeadersQueryInput): Promise<WorkspaceRootHeadersResult> {
    const workspace = this.app.getWorkspace(userId);
    if (!workspace) return { kind: 'denied' };
    try {
      const response = await workspace.account.client.get(
        `v1/workspaces/${workspace.workspaceId}/root-headers`,
        {
          searchParams: cursor === undefined ? undefined : { cursor },
          timeout: 10000,
          retry: 0,
          throwHttpErrors: false,
        }
      );
      if (response.status === 401 || response.status === 403)
        return { kind: 'denied' };
      // A missing route on an older server is not an empty directory.
      if (response.status !== 200) return { kind: 'unavailable' };
      const page = workspaceRootHeadersSchema.parse(await response.json());
      if (
        page.nextCursor !== null &&
        (page.nextCursor === cursor ||
          page.nextCursor !== page.items.at(-1)?.id)
      )
        return { kind: 'unavailable' };
      return { kind: 'headers', page };
    } catch {
      return { kind: 'unavailable' };
    }
  }

  async checkForChanges() {
    return { hasChanges: false };
  }
}
