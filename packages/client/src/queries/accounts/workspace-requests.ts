import type { WorkspaceRequest, WorkspaceRequestPage } from '@colanode/core';

/** The requests of this account for a workspace, the newest first. */
export type OwnWorkspaceRequestsQueryInput = {
  type: 'workspace.requests.own';
  accountId: string;
};

/** What server administrators see. */
export type WorkspaceRequestsQueryInput = {
  type: 'workspace.requests';
  accountId: string;
  list: 'waiting' | 'history';
  after?: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'workspace.requests.own': {
      input: OwnWorkspaceRequestsQueryInput;
      output: WorkspaceRequest[];
    };
    'workspace.requests': {
      input: WorkspaceRequestsQueryInput;
      output: WorkspaceRequestPage;
    };
  }
}
