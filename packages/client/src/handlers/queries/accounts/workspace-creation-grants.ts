import type { QueryHandler } from '@colanode/client/lib/types';
import {
  workspaceCreationAuditPageSchema,
  workspaceCreationGrantPageSchema,
  type QueryMap,
  type WorkspaceCreationGrantsQueryInput,
} from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';

export class WorkspaceCreationGrantsQueryHandler implements QueryHandler<WorkspaceCreationGrantsQueryInput> {
  constructor(private readonly app: AppService) {}

  async handleQuery(
    input: WorkspaceCreationGrantsQueryInput
  ): Promise<QueryMap['workspace.creation-grants']['output']> {
    const account = this.app.getAccount(input.accountId);
    if (!account) throw new Error('Sign in first.');

    const base = 'v1/accounts/workspace-creation-grants';
    const options = {
      retry: 0,
      timeout: 8000,
      searchParams: input.cursor ? { cursor: input.cursor } : undefined,
    };
    if (input.operation === 'audit') {
      const audit = await account.client
        .get(
          base + '/' + encodeURIComponent(input.targetAccountId) + '/audit',
          options
        )
        .json();
      return {
        kind: 'audit',
        page: workspaceCreationAuditPageSchema.parse(audit),
      };
    }
    const grants = await account.client.get(base + '/', options).json();
    return {
      kind: 'list',
      page: workspaceCreationGrantPageSchema.parse(grants),
    };
  }

  async checkForChanges() {
    return { hasChanges: false };
  }
}
