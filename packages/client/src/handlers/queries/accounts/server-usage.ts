import type { QueryHandler } from '@colanode/client/lib/types';
import type {
  ServerUsageQueryInput,
  ServerUsageSeriesQueryInput,
} from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';
import { usageOverviewSchema, usageSeriesSchema } from '@colanode/core';

const path = 'v1/accounts/server-administration/usage/';

const read = (
  app: AppService,
  accountId: string,
  url: string,
  searchParams?: Record<string, string>
) => {
  const account = app.getAccount(accountId);
  if (!account) throw new Error('Sign in first.');
  return account.client
    .get(url, { retry: 0, timeout: 15_000, searchParams })
    .json();
};

export class ServerUsageQueryHandler implements QueryHandler<ServerUsageQueryInput> {
  constructor(private readonly app: AppService) {}
  async checkForChanges() {
    return { hasChanges: false };
  }
  async handleQuery({ accountId }: ServerUsageQueryInput) {
    return usageOverviewSchema.parse(await read(this.app, accountId, path));
  }
}

export class ServerUsageSeriesQueryHandler implements QueryHandler<ServerUsageSeriesQueryInput> {
  constructor(private readonly app: AppService) {}
  async checkForChanges() {
    return { hasChanges: false };
  }
  async handleQuery(input: ServerUsageSeriesQueryInput) {
    const { accountId, range, workspaceId, spaceId } = input;
    return usageSeriesSchema.parse(
      await read(this.app, accountId, path + 'series', {
        range,
        ...(workspaceId && { workspaceId }),
        ...(spaceId && { spaceId }),
      })
    );
  }
}
