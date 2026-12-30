import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import type { QueryHandler } from '@colanode/client/lib/types';
import type {
  ChangeHistoryBodyQueryInput,
  ChangeHistoryQueryInput,
} from '@colanode/client/queries';
import type { HistoryBodyResponse, HistoryResponse } from '@colanode/core';

abstract class HistoryQueryHandlerBase extends WorkspaceQueryHandlerBase {
  /** Null when the server cannot be reached, or does not show it. */
  protected async read<T>(
    userId: string,
    path: string,
    searchParams: Record<string, string>
  ): Promise<T | null> {
    try {
      const workspace = this.getWorkspace(userId);
      return await workspace.account.client
        .get(`v1/workspaces/${workspace.workspaceId}/change-history/${path}`, {
          searchParams,
          retry: 0,
        })
        .json<T>();
    } catch {
      return null;
    }
  }

  public async checkForChanges() {
    return { hasChanges: false as const };
  }
}

export class ChangeHistoryQueryHandler
  extends HistoryQueryHandlerBase
  implements QueryHandler<ChangeHistoryQueryInput>
{
  public handleQuery({ userId, nodeId, before }: ChangeHistoryQueryInput) {
    return this.read<HistoryResponse>(
      userId,
      encodeURIComponent(nodeId),
      before ? { before } : {}
    );
  }
}

export class ChangeHistoryBodyQueryHandler
  extends HistoryQueryHandlerBase
  implements QueryHandler<ChangeHistoryBodyQueryInput>
{
  public handleQuery({ userId, nodeId, range }: ChangeHistoryBodyQueryInput) {
    return this.read<HistoryBodyResponse>(
      userId,
      `${encodeURIComponent(nodeId)}/body`,
      range
    );
  }
}
