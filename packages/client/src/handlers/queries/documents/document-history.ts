import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import type { QueryHandler } from '@colanode/client/lib/types';
import type { DocumentHistoryQueryInput } from '@colanode/client/queries';
import type { DocumentHistoryResponse } from '@colanode/core';

export class DocumentHistoryQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<DocumentHistoryQueryInput>
{
  public async handleQuery(input: DocumentHistoryQueryInput) {
    try {
      const workspace = this.getWorkspace(input.userId);
      const searchParams = new URLSearchParams();
      for (const [key, value] of Object.entries(input.selection)) {
        if (value !== undefined) searchParams.set(key, value);
      }
      return await workspace.account.client
        .get(
          `v1/workspaces/${workspace.workspaceId}/document-history/${encodeURIComponent(input.nodeId)}`,
          { searchParams, retry: 0 }
        )
        .json<DocumentHistoryResponse>();
    } catch {
      return null;
    }
  }

  public async checkForChanges() {
    return { hasChanges: false };
  }
}
