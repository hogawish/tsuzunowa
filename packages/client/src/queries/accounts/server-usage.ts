import type {
  ServerMeasurementPoints,
  ServerMeasurements,
  UsageOverview,
  UsageRange,
  UsageSeries,
} from '@colanode/core';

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
export type ServerMeasurementsQueryInput = {
  type: 'server.measurements';
  accountId: string;
  range: UsageRange;
};
export type ServerMeasurementPointsQueryInput = {
  type: 'server.measurements.points';
  accountId: string;
  range: UsageRange;
  measure: string;
};
export type ServerReadingsRequestQueryInput = {
  type: 'server.readings.request';
  accountId: string;
  from: string;
  to: string;
};
/** What to fetch. The answer can be too large to pass on as a result. */
export type ServerReadingsRequest = {
  url: string;
  headers: Record<string, string>;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'server.usage': { input: ServerUsageQueryInput; output: UsageOverview };
    'server.usage.series': {
      input: ServerUsageSeriesQueryInput;
      output: UsageSeries;
    };
    'server.measurements': {
      input: ServerMeasurementsQueryInput;
      output: ServerMeasurements;
    };
    'server.measurements.points': {
      input: ServerMeasurementPointsQueryInput;
      output: ServerMeasurementPoints;
    };
    'server.readings.request': {
      input: ServerReadingsRequestQueryInput;
      output: ServerReadingsRequest;
    };
  }
}
