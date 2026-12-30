import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import type { QueryHandler } from '@colanode/client/lib/types';
import {
  userPreviousAccess,
  type UserPreviousAccess,
  type UserPreviousAccessQueryInput,
} from '@colanode/client/queries';

export class UserPreviousAccessQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<UserPreviousAccessQueryInput>
{
  async checkForChanges() {
    return { hasChanges: false };
  }

  async handleQuery(
    input: UserPreviousAccessQueryInput
  ): Promise<UserPreviousAccess> {
    const workspace = this.getWorkspace(input.userId);
    const raw = await workspace.account.client
      .get(
        `v1/workspaces/${workspace.workspaceId}/users/${input.targetUserId}/previous-access`,
        { retry: 0, timeout: 8000 }
      )
      .json();
    return userPreviousAccess.parse(raw);
  }
}
