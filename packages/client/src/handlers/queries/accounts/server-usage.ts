import type { QueryHandler } from '@colanode/client/lib/types';
import type {
  ServerMeasurementPointsQueryInput,
  ServerMeasurementsQueryInput,
  ServerReadingsRequest,
  ServerReadingsRequestQueryInput,
  ServerUsageQueryInput,
  ServerUsageSeriesQueryInput,
} from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';
import {
  ApiHeader,
  build,
  serverMeasurementPointsSchema,
  serverMeasurementsSchema,
  usageOverviewSchema,
  usageSeriesSchema,
} from '@colanode/core';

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

export class ServerMeasurementsQueryHandler implements QueryHandler<ServerMeasurementsQueryInput> {
  constructor(private readonly app: AppService) {}
  async checkForChanges() {
    return { hasChanges: false };
  }
  async handleQuery({ accountId, range }: ServerMeasurementsQueryInput) {
    return serverMeasurementsSchema.parse(
      await read(this.app, accountId, path + 'measurements', { range })
    );
  }
}

export class ServerMeasurementPointsQueryHandler implements QueryHandler<ServerMeasurementPointsQueryInput> {
  constructor(private readonly app: AppService) {}
  async checkForChanges() {
    return { hasChanges: false };
  }
  async handleQuery(input: ServerMeasurementPointsQueryInput) {
    const { accountId, range, measure } = input;
    return serverMeasurementPointsSchema.parse(
      await read(this.app, accountId, path + 'measurements/points', {
        range,
        measure,
      })
    );
  }
}

export class ServerReadingsRequestQueryHandler implements QueryHandler<ServerReadingsRequestQueryInput> {
  constructor(private readonly app: AppService) {}
  async checkForChanges() {
    return { hasChanges: false };
  }
  async handleQuery(
    input: ServerReadingsRequestQueryInput
  ): Promise<ServerReadingsRequest> {
    const account = this.app.getAccount(input.accountId);
    if (!account) throw new Error('Sign in first.');
    const { from, to } = input;
    return {
      url: `${account.server.httpBaseUrl}/${path}readings.csv?${new URLSearchParams({ from, to })}`,
      headers: {
        Authorization: `Bearer ${account.token}`,
        [ApiHeader.ClientType]: this.app.meta.type,
        [ApiHeader.ClientPlatform]: this.app.meta.platform,
        [ApiHeader.ClientVersion]: build.version,
      },
    };
  }
}
