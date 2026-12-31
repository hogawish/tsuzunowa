import type { QueryHandler } from '@colanode/client/lib/types';
import type {
  OwnWorkspaceRequestsQueryInput,
  WorkspaceRequestsQueryInput,
} from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';
import {
  ownWorkspaceRequestsSchema,
  workspaceRequestPageSchema,
} from '@colanode/core';

const read = (
  app: AppService,
  accountId: string,
  path: string,
  after?: string
) => {
  const account = app.getAccount(accountId);
  if (!account) throw new Error('Sign in first.');
  return account.client
    .get(`v1/accounts/${path}`, {
      retry: 0,
      timeout: 8000,
      searchParams: after ? { after } : undefined,
    })
    .json();
};

export class OwnWorkspaceRequestsQueryHandler implements QueryHandler<OwnWorkspaceRequestsQueryInput> {
  constructor(private readonly app: AppService) {}

  async checkForChanges() {
    return { hasChanges: false };
  }

  async handleQuery({ accountId }: OwnWorkspaceRequestsQueryInput) {
    const raw = await read(this.app, accountId, 'workspace-requests');
    return ownWorkspaceRequestsSchema.parse(raw).requests;
  }
}

export class WorkspaceRequestsQueryHandler implements QueryHandler<WorkspaceRequestsQueryInput> {
  constructor(private readonly app: AppService) {}

  async checkForChanges() {
    return { hasChanges: false };
  }

  async handleQuery({ accountId, list, after }: WorkspaceRequestsQueryInput) {
    const base = 'server-administration/workspace-requests';
    const path = list === 'history' ? `${base}/history` : base;
    const raw = await read(this.app, accountId, path, after);
    return workspaceRequestPageSchema.parse(raw);
  }
}
