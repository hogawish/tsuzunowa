import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import type { ChangeCheckResult, QueryHandler } from '@colanode/client/lib';
import { fetchMatchingRecords } from '@colanode/client/lib/ranked-records';
import type { MatchingRecordsQueryInput } from '@colanode/client/queries/records/matching-records';

export class MatchingRecordsQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<MatchingRecordsQueryInput>
{
  public async handleQuery(input: MatchingRecordsQueryInput) {
    const workspace = this.getWorkspace(input.userId);
    return fetchMatchingRecords(
      workspace.database,
      input,
      workspace.chatEnabled
    );
  }

  // Asked for at the moment it is needed, and not kept up to date.
  public async checkForChanges(): Promise<
    ChangeCheckResult<MatchingRecordsQueryInput>
  > {
    return { hasChanges: false };
  }
}
