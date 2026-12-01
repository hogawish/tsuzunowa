import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import type {
  ChangeCheckResult,
  QueryHandler,
} from '@colanode/client/lib/types';
import type { QueryMap } from '@colanode/client/queries';
import type { GroupQueryInput } from '@colanode/client/queries/groups';
import type { Event } from '@colanode/client/types/events';
import type { WorkspaceGroup } from '@colanode/core';

export class GroupQueryHandler<T extends GroupQueryInput>
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<T>
{
  async handleQuery(input: T): Promise<QueryMap[T['type']]['output']> {
    const workspace = this.getWorkspace(input.userId);
    if (input.type === 'group.access')
      return workspace.collaborations.getGroupRoles();
    const base = `v1/workspaces/${workspace.workspaceId}/groups`;
    if (input.type === 'group.list') {
      const data = await workspace.account.client
        .get(base + '/')
        .json<{ groups: WorkspaceGroup[] }>();
      return data.groups;
    }
    return workspace.account.client
      .get(`${base}/targets/${encodeURIComponent(input.targetId)}`)
      .json<QueryMap[T['type']]['output']>();
  }
  async checkForChanges(event: Event, input: T): Promise<ChangeCheckResult<T>> {
    if (
      'workspace' in event &&
      event.workspace.userId === input.userId &&
      (event.type === 'collaboration.created' ||
        event.type === 'collaboration.deleted')
    )
      return { hasChanges: true };
    return { hasChanges: false };
  }
}
