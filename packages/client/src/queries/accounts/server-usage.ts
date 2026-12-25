import type { UsageOverview, UsageRange, UsageSeries } from '@colanode/core';

export type ServerUsageQueryInput = {
  type: 'server.usage';
  accountId: string;
};
export type ServerUsageSeriesQueryInput = {
  type: 'server.usage.series';
  accountId: string;
  range: UsageRange;
  workspaceId?: string;
  spaceId?: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'server.usage': { input: ServerUsageQueryInput; output: UsageOverview };
    'server.usage.series': {
      input: ServerUsageSeriesQueryInput;
      output: UsageSeries;
    };
  }
}
