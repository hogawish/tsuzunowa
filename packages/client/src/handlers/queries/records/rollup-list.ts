import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import type { ChangeCheckResult, QueryHandler } from '@colanode/client/lib';
import { fetchRollups } from '@colanode/client/lib/rollups';
import type { RollupListQueryInput } from '@colanode/client/queries/records/rollup-list';

export class RollupListQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<RollupListQueryInput>
{
  public async handleQuery(input: RollupListQueryInput) {
    const workspace = this.getWorkspace(input.userId);
    return fetchRollups(
      workspace.database,
      input.databaseId,
      input.recordIds,
      workspace.chatEnabled
    );
  }

  // The view coalesces local node events before it asks again.
  public async checkForChanges(): Promise<
    ChangeCheckResult<RollupListQueryInput>
  > {
    return { hasChanges: false };
  }
}
