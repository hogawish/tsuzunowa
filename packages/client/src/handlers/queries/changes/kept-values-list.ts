import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import { ChangeCheckResult, QueryHandler } from '@colanode/client/lib/types';
import { KeptValuesListQueryInput } from '@colanode/client/queries/changes/kept-values-list';
import { Event } from '@colanode/client/types/events';
import { KeptValue } from '@colanode/client/types/kept-values';

export class KeptValuesListQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<KeptValuesListQueryInput>
{
  public async handleQuery(
    input: KeptValuesListQueryInput
  ): Promise<KeptValue[]> {
    return this.getWorkspace(input.userId).keptValues.list();
  }

  public async checkForChanges(
    event: Event,
    input: KeptValuesListQueryInput
  ): Promise<ChangeCheckResult<KeptValuesListQueryInput>> {
    if (event.type !== 'kept.values.changed' || event.userId !== input.userId)
      return { hasChanges: false };
    return { hasChanges: true, result: await this.handleQuery(input) };
  }
}
