import { sql } from 'kysely';

import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import { ChangeCheckResult, QueryHandler } from '@colanode/client/lib/types';
import { DocumentOutboxGetQueryInput } from '@colanode/client/queries/documents/document-outbox-get';
import { Event } from '@colanode/client/types/events';

export class DocumentOutboxGetQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<DocumentOutboxGetQueryInput>
{
  public async handleQuery(
    input: DocumentOutboxGetQueryInput
  ): Promise<boolean> {
    const pending = await this.getWorkspace(input.userId)
      .database.selectFrom('mutations')
      .select('id')
      .where('type', '=', 'document.update')
      .where(
        sql<string>`json_extract(data, '$.documentId')`,
        '=',
        input.documentId
      )
      .limit(1)
      .executeTakeFirst();

    return pending !== undefined;
  }

  public async checkForChanges(
    event: Event,
    input: DocumentOutboxGetQueryInput,
    previous: boolean
  ): Promise<ChangeCheckResult<DocumentOutboxGetQueryInput>> {
    if (
      event.type === 'workspace.deleted' &&
      event.workspace.userId === input.userId
    ) {
      return { hasChanges: previous, result: false };
    }
    if (
      event.type !== 'document.outbox.changed' ||
      event.userId !== input.userId ||
      !event.documentIds.includes(input.documentId)
    ) {
      return { hasChanges: false };
    }

    const pending = await this.handleQuery(input);
    return { hasChanges: pending !== previous, result: pending };
  }
}
