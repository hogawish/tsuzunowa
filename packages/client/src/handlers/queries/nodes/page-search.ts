import { CompiledQuery } from 'kysely';

import { SelectNode } from '@colanode/client/databases/workspace';
import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import { ChangeCheckResult, QueryHandler } from '@colanode/client/lib';
import { mapNode } from '@colanode/client/lib/mappers';
import { buildPageSearchQuery } from '@colanode/client/lib/page-search';
import { PageSearchQueryInput } from '@colanode/client/queries/nodes/page-search';
import { LocalPageNode } from '@colanode/client/types/nodes';

export class PageSearchQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<PageSearchQueryInput>
{
  public async handleQuery(
    input: PageSearchQueryInput
  ): Promise<LocalPageNode[]> {
    const workspace = this.getWorkspace(input.userId);
    const { sql, parameters } = buildPageSearchQuery({
      ...input,
      archived: workspace.archives?.ids,
    });
    const result = await workspace.database.executeQuery(
      CompiledQuery.raw(sql, parameters) as CompiledQuery<SelectNode>
    );
    return result.rows.map((row) => mapNode(row) as LocalPageNode);
  }

  // Asked once for each text typed, never watched.
  public async checkForChanges(): Promise<
    ChangeCheckResult<PageSearchQueryInput>
  > {
    return { hasChanges: false };
  }
}
