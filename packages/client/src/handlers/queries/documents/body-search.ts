import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import { QueryHandler } from '@colanode/client/lib/types';
import {
  BodySearchPage,
  BodySearchQueryInput,
  bodySearchPageSchema,
} from '@colanode/client/queries';

export class BodySearchQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<BodySearchQueryInput>
{
  public async handleQuery(
    input: BodySearchQueryInput
  ): Promise<BodySearchPage | null> {
    try {
      const workspace = this.getWorkspace(input.userId);
      const found = workspace.searchHere(input);
      if (found) return await found;
      const response = await workspace.account.client
        .post(`v1/workspaces/${workspace.workspaceId}/bodies/search`, {
          json: {
            q: input.query,
            cursor: input.cursor,
            databases: true,
            ...(input.archived && { archived: true }),
          },
          timeout: 10000,
          retry: 0,
        })
        .json<unknown>();
      return bodySearchPageSchema.parse(response);
    } catch {
      // The Web follower must receive a result even when the network fails.
      return null;
    }
  }

  public async checkForChanges() {
    return { hasChanges: false };
  }
}
