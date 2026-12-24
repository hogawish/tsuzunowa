import { HTTPError } from 'ky';

import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import { syncMetrics } from '@colanode/client/lib/sync-metrics';
import { QueryHandler } from '@colanode/client/lib/types';
import {
  browseBodySchema,
  browseListSchema,
  browseNodeSchema,
  QueryMap,
  WorkspaceBrowseQueryInput,
  WorkspaceReadModeQueryInput,
} from '@colanode/client/queries';

export class WorkspaceReadModeQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<WorkspaceReadModeQueryInput>
{
  public async handleQuery(input: WorkspaceReadModeQueryInput) {
    return this.app.getWorkspace(input.userId)?.readOnDemand
      ? ('on-demand' as const)
      : ('full' as const);
  }

  public async checkForChanges() {
    return { hasChanges: false };
  }
}

export class WorkspaceBrowseQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<WorkspaceBrowseQueryInput>
{
  public async handleQuery(
    input: WorkspaceBrowseQueryInput
  ): Promise<QueryMap['workspace.browse']['output']> {
    const workspace = this.app.getWorkspace(input.userId);
    if (!workspace?.readOnDemand) return { kind: 'denied' };
    const base = `v1/workspaces/${workspace.workspaceId}`;
    const client = workspace.account.client;
    const cache = workspace.browseCache;
    const options = { timeout: 10000, retry: 0 };

    try {
      if (input.offline) {
        const requireVerified = workspace.requiresVerifiedOfflineBody;
        if (input.operation === 'list') {
          return {
            kind: 'list',
            list: {
              items: input.parentId ? [] : await cache.list(requireVerified),
              nextCursor: null,
            },
          };
        }
        if (input.operation === 'node') {
          const node = await cache.getNode(input.nodeId, requireVerified);
          syncMetrics?.offlineRead('node', node ? 'hit' : 'miss');
          return node ? { kind: 'node', node } : { kind: 'unavailable' };
        }
        const cached = await cache.getBody(input.nodeId, requireVerified);
        syncMetrics?.offlineRead('body', cached ? 'hit' : 'miss');
        return cached ? { kind: 'body', ...cached } : { kind: 'unavailable' };
      }
      workspace.account.socket.watchWorkspace(input.userId);
      if (input.operation === 'list') {
        const path = input.parentId
          ? `/browse/${encodeURIComponent(input.parentId)}/children`
          : '/browse';
        const response = await client
          .get(base + path, {
            ...options,
            ...syncMetrics?.httpOptions('browseList'),
            searchParams: input.cursor ? { cursor: input.cursor } : undefined,
          })
          .json<unknown>();
        return { kind: 'list', list: browseListSchema.parse(response) };
      }
      const nodeId = encodeURIComponent(input.nodeId);
      if (input.operation === 'node') {
        const response = await client
          .get(`${base}/browse/${nodeId}`, {
            ...options,
            ...syncMetrics?.httpOptions('browseNode'),
          })
          .json<unknown>();
        return { kind: 'node', node: browseNodeSchema.parse(response) };
      }
      const response = await client
        .get(`${base}/bodies/${nodeId}/snapshot`, {
          ...options,
          ...syncMetrics?.httpOptions('browseBody'),
          searchParams: { view: 'content' },
        })
        .json<unknown>();
      const body = browseBodySchema.parse(response);
      if (body.id !== input.nodeId) return { kind: 'unavailable' };
      const pinned =
        body.offlineAllowed === undefined &&
        workspace.requiresVerifiedOfflineBody
          ? false
          : await cache.remember(body, input.title).catch(() => false);
      const onlineFolderShare =
        body.kind === 'page' &&
        body.mode === 'shared' &&
        body.folderShareOnly === true &&
        body.offlineAllowed === false;
      if (
        workspace.chatEnabled === false &&
        body.offlineAllowed !== true &&
        !onlineFolderShare
      ) {
        return { kind: 'denied' };
      }
      return { kind: 'body', body, pinned };
    } catch (error) {
      if (input.offline && input.operation !== 'list') {
        syncMetrics?.offlineRead(input.operation, 'error');
      }
      if (
        error instanceof HTTPError &&
        [401, 403, 404].includes(error.response.status)
      ) {
        if (input.operation !== 'list')
          await cache.forget(input.nodeId).catch(() => {});
        return { kind: 'denied' };
      }
      return { kind: 'unavailable' };
    }
  }

  public async checkForChanges() {
    return { hasChanges: false };
  }
}
