import { HTTPError } from 'ky';

import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import { QueryHandler } from '@colanode/client/lib/types';
import {
  browseBodySchema,
  browseListSchema,
  browseNodeSchema,
  QueryMap,
  WorkspaceBrowseQueryInput,
  WorkspaceReadModeQueryInput,
} from '@colanode/client/queries';
import { browseTablePageSchema, browseViewListSchema } from '@colanode/core';
import { canOpenBrowseDraft } from '@colanode/client/services/workspaces/browse-drafts';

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
        if (input.operation === 'list') {
          return {
            kind: 'list',
            list: {
              items: input.parentId ? [] : await cache.list(),
              nextCursor: null,
            },
          };
        }
        if (input.operation === 'node') {
          const node = await cache.getNode(input.nodeId);
          return node ? { kind: 'node', node } : { kind: 'unavailable' };
        }
        if (input.operation === 'body') {
          const cached = await cache.getBody(input.nodeId);
          if (cached) return { kind: 'body', ...cached };
        }
        return { kind: 'unavailable' };
      }
      workspace.account.socket.watchWorkspace(input.userId);
      if (input.operation === 'drafts') {
        if (!(await canOpenBrowseDraft(workspace, input.nodeId)))
          return { kind: 'denied' };
        return {
          kind: 'drafts',
          drafts: await workspace.browseDrafts.list(input.nodeId),
        };
      }
      if (input.operation === 'list') {
        const path = input.parentId
          ? `/browse/${encodeURIComponent(input.parentId)}/children`
          : '/browse';
        const response = await client
          .get(base + path, {
            ...options,
            searchParams: input.cursor ? { cursor: input.cursor } : undefined,
          })
          .json<unknown>();
        return { kind: 'list', list: browseListSchema.parse(response) };
      }
      if (input.operation === 'views' || input.operation === 'table') {
        const viewsPath = `${base}/browse/${encodeURIComponent(input.databaseId)}/views`;
        const path =
          input.operation === 'views'
            ? viewsPath
            : `${viewsPath}/${encodeURIComponent(input.viewId)}/rows`;
        const response = await client
          .get(path, {
            ...options,
            searchParams: input.cursor ? { cursor: input.cursor } : undefined,
          })
          .json<unknown>();
        return input.operation === 'views'
          ? { kind: 'views', views: browseViewListSchema.parse(response) }
          : { kind: 'table', table: browseTablePageSchema.parse(response) };
      }
      const nodeId = encodeURIComponent(input.nodeId);
      if (input.operation === 'node') {
        const response = await client
          .get(`${base}/browse/${nodeId}`, options)
          .json<unknown>();
        return { kind: 'node', node: browseNodeSchema.parse(response) };
      }
      const response = await client
        .get(`${base}/bodies/${nodeId}/snapshot`, {
          ...options,
          searchParams: { view: 'content' },
        })
        .json<unknown>();
      const body = browseBodySchema.parse(response);
      if (body.id !== input.nodeId) return { kind: 'unavailable' };
      const pinned = await cache.remember(body, input.title).catch(() => false);
      return { kind: 'body', body, pinned };
    } catch (error) {
      if (error instanceof HTTPError) {
        const status = error.response.status;
        if ([401, 403, 404].includes(status)) {
          if (input.operation === 'node' || input.operation === 'body')
            await cache.forget(input.nodeId).catch(() => {});
          return { kind: 'denied' };
        }
        if (input.operation === 'table') {
          if (status === 409) return { kind: 'view-changed' };
          if (status === 422) return { kind: 'unsupported-view' };
          if (status === 413) return { kind: 'table-too-large' };
        }
      }
      return { kind: 'unavailable' };
    }
  }

  public async checkForChanges() {
    return { hasChanges: false };
  }
}
