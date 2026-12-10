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
import {
  browseBoardColumnsSchema,
  browseBoardPageSchema,
  browseTablePageSchema,
  browseViewListSchema,
} from '@colanode/core';
import { canOpenBrowseDraft } from '@colanode/client/services/workspaces/browse-drafts';

export class WorkspaceReadModeQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<WorkspaceReadModeQueryInput>
{
  public async handleQuery(
    input: WorkspaceReadModeQueryInput
  ): Promise<QueryMap['workspace.read-mode']['output']> {
    const workspace = this.app.getWorkspace(input.userId);
    const mode = workspace?.readOnDemand ? 'on-demand' : 'full';
    // Old and new tabs can share a leader during an update.
    return input.detail ? { mode, hold: workspace?.readModeBlockedBy } : mode;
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
      if ('databaseId' in input) {
        const viewsPath = `${base}/browse/${encodeURIComponent(input.databaseId)}/views`;
        const searchParams = new URLSearchParams();
        if (input.cursor) searchParams.set('cursor', input.cursor);
        if (input.operation === 'views') {
          const views = await client
            .get(viewsPath, { ...options, searchParams })
            .json<unknown>();
          return { kind: 'views', views: browseViewListSchema.parse(views) };
        }
        const viewPath = `${viewsPath}/${encodeURIComponent(input.viewId)}`;
        if (input.operation === 'board-column') {
          searchParams.set('version', input.version);
          searchParams.set('column', input.column ?? '');
          const page = await client
            .get(viewPath + '/board/rows', { ...options, searchParams })
            .json<unknown>();
          return {
            kind: 'board-column',
            page: browseBoardPageSchema.parse(page),
          };
        }
        if (input.operation === 'board') {
          const board = await client
            .get(viewPath + '/board', { ...options, searchParams })
            .json<unknown>();
          return {
            kind: 'board',
            board: browseBoardColumnsSchema.parse(board),
          };
        }
        const table = await client
          .get(viewPath + '/rows', { ...options, searchParams })
          .json<unknown>();
        return { kind: 'table', table: browseTablePageSchema.parse(table) };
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
        if ('databaseId' in input && input.operation !== 'views') {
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
