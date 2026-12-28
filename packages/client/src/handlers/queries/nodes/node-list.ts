// Modified: derive record activity before query filtering and sorting.
import { sql } from 'kysely';

import { SelectNode } from '@colanode/client/databases';
import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import { mapNode } from '@colanode/client/lib';
import { cachedNodeOutsideChat } from '@colanode/client/lib/chat-policy';
import { activityNodesSql } from '@colanode/client/lib/record-activity';
import {
  buildNodeFiltersQuery,
  buildNodeSortsQuery,
} from '@colanode/client/lib/nodes';
import { ChangeCheckResult, QueryHandler } from '@colanode/client/lib/types';
import { NodeListQueryInput } from '@colanode/client/queries/nodes/node-list';
import { LocalNode } from '@colanode/client/types/nodes';

export class NodeListQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<NodeListQueryInput>
{
  public async handleQuery(input: NodeListQueryInput): Promise<LocalNode[]> {
    const rows = await this.fetchNodes(input);
    return rows.map(mapNode) as LocalNode[];
  }

  public async checkForChanges(): Promise<
    ChangeCheckResult<NodeListQueryInput>
  > {
    return {
      hasChanges: false,
    };
  }

  private async fetchNodes(input: NodeListQueryInput): Promise<SelectNode[]> {
    const workspace = this.getWorkspace(input.userId);
    workspace.fileAhead?.noteQuery(input.filters);

    const filterQuery = buildNodeFiltersQuery(input.filters);
    const sortQuery = buildNodeSortsQuery(input.sorts);

    const policy =
      workspace.chatEnabled === false
        ? sql`AND ${cachedNodeOutsideChat(sql.ref('n.id'))}`
        : sql``;
    let suffix = '';

    if (sortQuery) {
      suffix += ` ORDER BY ${sortQuery}`;
    }

    if (input.limit !== undefined && input.limit > 0) {
      suffix += ` LIMIT ${input.limit}`;
    }

    const query = sql<SelectNode>`
      SELECT * FROM ${sql.raw(activityNodesSql)} n
      WHERE 1=1 ${sql.raw(filterQuery)} ${policy}
      ${sql.raw(suffix)}
    `.compile(workspace.database);

    const result = await workspace.database.executeQuery(query);
    return result.rows;
  }
}
