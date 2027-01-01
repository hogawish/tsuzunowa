import { sql } from 'kysely';

import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import { ChangeCheckResult, QueryHandler } from '@colanode/client/lib/types';
import { UndoneChangesListQueryInput } from '@colanode/client/queries/changes/undone-changes-list';
import {
  StoredUndoneChange,
  UndoneChange,
} from '@colanode/client/types/undone-changes';

export class UndoneChangesListQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<UndoneChangesListQueryInput>
{
  public async handleQuery(
    input: UndoneChangesListQueryInput
  ): Promise<StoredUndoneChange[]> {
    const rows = await this.getWorkspace(input.userId)
      .database.selectFrom('undone_changes')
      .selectAll()
      // As they were taken back: a page before what is in it.
      .orderBy(sql`rowid`, 'asc')
      .execute();

    return rows
      .map(({ id, data }) => ({ id, change: JSON.parse(data) as UndoneChange }))
      .filter(({ change }) => !('isWaiting' in change));
  }

  // It is read again on 'undone.changes.added', and not kept as a live query.
  public async checkForChanges(): Promise<
    ChangeCheckResult<UndoneChangesListQueryInput>
  > {
    return { hasChanges: false };
  }
}
