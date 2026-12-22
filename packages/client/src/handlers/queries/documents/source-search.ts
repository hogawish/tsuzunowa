import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import {
  sourceSearchPageSchema,
  type SourceSearchInput,
} from '@colanode/client/queries';
import { parseNotionSourceUrl } from '@colanode/core';
export class SourceSearchHandler extends WorkspaceQueryHandlerBase {
  async handleQuery(input: SourceSearchInput) {
    try {
      const source = parseNotionSourceUrl(input.url);
      if (!source) return null;
      const w = this.getWorkspace(input.userId);
      return sourceSearchPageSchema.parse(
        await w.account.client
          .post(`v1/workspaces/${w.workspaceId}/bodies/source-search`, {
            json: { url: source.lookupUrl, after: input.after },
            retry: 0,
            timeout: 10000,
          })
          .json()
      );
    } catch {
      return null;
    }
  }
  async checkForChanges() {
    return { hasChanges: false };
  }
}
