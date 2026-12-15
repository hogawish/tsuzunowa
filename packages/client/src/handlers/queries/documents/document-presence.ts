import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import { syncMetrics } from '@colanode/client/lib/sync-metrics';
import type { QueryHandler } from '@colanode/client/lib/types';
import type {
  ConnectionInput,
  DocumentPresence,
  DocumentPresenceInput,
} from '@colanode/client/queries';
import type { Event } from '@colanode/client/types/events';

export class ConnectionQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<ConnectionInput>
{
  async handleQuery(input: ConnectionInput) {
    return this.getWorkspace(input.userId).account.socket.isConnected();
  }
  async checkForChanges(
    event: Event,
    input: ConnectionInput,
    previous: boolean
  ) {
    if (
      event.type === 'workspace.deleted' &&
      event.workspace.userId === input.userId
    )
      return { hasChanges: previous, result: false };
    if (
      event.type !== 'account.connection.opened' &&
      event.type !== 'account.connection.closed'
    )
      return { hasChanges: false };
    const account = this.getWorkspace(input.userId).account;
    if (event.accountId !== account.id) return { hasChanges: false };
    const result =
      event.type === 'account.connection.opened' &&
      account.socket.isConnected();
    return { hasChanges: result !== previous, result };
  }
}

export class DocumentPresenceQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<DocumentPresenceInput>
{
  async handleQuery(input: DocumentPresenceInput): Promise<DocumentPresence> {
    try {
      const workspace = this.getWorkspace(input.userId);
      const response = await workspace.account.client.get(
        `v1/workspaces/${workspace.workspaceId}/bodies/${encodeURIComponent(input.documentId)}/presence`,
        {
          ...syncMetrics?.httpOptions('presence'),
          timeout: 10000,
          retry: 0,
          throwHttpErrors: false,
        }
      );
      if (response.status === 403 || response.status === 401) return 'denied';
      const data = await response.json<{ revision?: unknown; code?: string }>();
      if (response.status === 404 && data?.code === 'not_found')
        return 'denied';
      if (
        response.status === 200 &&
        (data?.revision === null ||
          (typeof data?.revision === 'string' && /^\d+$/.test(data.revision)))
      )
        return { revision: data.revision };
    } catch {
      // A timeout, old server or invalid response cannot confirm an empty page.
    }
    return 'unavailable';
  }
  async checkForChanges() {
    return { hasChanges: false };
  }
}
