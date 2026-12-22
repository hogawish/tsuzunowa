import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import type { ChangeCheckResult, QueryHandler } from '@colanode/client/lib';
import { fetchRankedRecords } from '@colanode/client/lib/ranked-records';
import type { RankedRecordsQueryInput } from '@colanode/client/queries/records/ranked-records';

export class RankedRecordsQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<RankedRecordsQueryInput>
{
  public async handleQuery(input: RankedRecordsQueryInput) {
    const workspace = this.getWorkspace(input.userId);
    return fetchRankedRecords(workspace.database, input, workspace.chatEnabled);
  }

  // The view coalesces local node events before refreshing its bounded window.
  public async checkForChanges(): Promise<
    ChangeCheckResult<RankedRecordsQueryInput>
  > {
    return { hasChanges: false };
  }
}
