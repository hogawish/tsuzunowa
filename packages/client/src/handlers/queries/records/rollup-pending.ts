import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import type { ChangeCheckResult, QueryHandler } from '@colanode/client/lib';
import { isAnyRollupChanging } from '@colanode/client/lib/rollups';
import type { RollupPendingQueryInput } from '@colanode/client/queries/records/rollup-pending';

export class RollupPendingQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<RollupPendingQueryInput>
{
  public async handleQuery(input: RollupPendingQueryInput) {
    const workspace = this.getWorkspace(input.userId);
    return isAnyRollupChanging(
      workspace.database,
      input.databaseId,
      input.fieldIds,
      workspace.chatEnabled
    );
  }

  // The view coalesces local events before it asks again.
  public async checkForChanges(): Promise<
    ChangeCheckResult<RollupPendingQueryInput>
  > {
    return { hasChanges: false };
  }
}
