import { useState } from 'react';

import {
  formatBytes,
  type UsageRange,
  type UsageScopeName,
  type UsageSeries,
} from '@colanode/core';
import {
  type CsvCell,
  csvTime,
  saveCsv,
} from '@colanode/ui/components/accounts/usage/csv';
import { RawReadings } from '@colanode/ui/components/accounts/usage/raw-readings';
import {
  RangePicker,
  ServerMeasurements,
} from '@colanode/ui/components/accounts/usage/server-measurements';
import {
  FreeSpace,
  Limit,
  StorageInUse,
} from '@colanode/ui/components/accounts/usage/storage-in-use';
import {
  UsageChart,
  type UsageChartBucket,
} from '@colanode/ui/components/accounts/usage/usage-chart';
import { Button } from '@colanode/ui/components/ui/button';
import { useQuery } from '@colanode/ui/hooks/use-query';
import { cn } from '@colanode/ui/lib/utils';

const size = (bytes: number) => formatBytes(Math.round(bytes), 1);

/** Every bucket of the period, so that a gap takes up its own width. */
export const fillBuckets = (series: UsageSeries) => {
  const width = series.minutes * 60_000;
  const capacity = new Map(series.capacity.map((row) => [row.at, row]));
  const traffic = new Map(series.traffic.map((row) => [row.at, row]));
  const recorded = new Set(series.recorded);
  const attachments: UsageChartBucket[] = [];
  const content: UsageChartBucket[] = [];
  const transfer: UsageChartBucket[] = [];
  for (let at = Date.parse(series.from); at < Date.parse(series.to); ) {
    const key = new Date(at).toISOString();
    const sample = capacity.get(key);
    const moved = traffic.get(key);
    attachments.push({
      at: key,
      values: sample
        ? [
            Math.max(0, sample.fileBytes - sample.movedFileBytes),
            sample.movedFileBytes,
          ]
        : null,
    });
    content.push({
      at: key,
      values: sample
        ? [sample.nodeBytes + sample.documentBytes, sample.historyBytes]
        : null,
    });
    transfer.push({
      at: key,
      values: recorded.has(key)
        ? [moved?.txBytes ?? 0, moved?.rxBytes ?? 0]
        : null,
    });
    at += width;
  }
  return { attachments, content, transfer };
};

const scopeLabel = (
  scope: UsageScopeName,
  kind: 'Workspace' | 'Space'
): string =>
  scope.name ??
  (scope.hidden
    ? `Name hidden · ${scope.id}`
    : scope.deleted
      ? `Deleted ${kind}`
      : `Untitled ${kind}`);

export const scopesCsv = (
  series: UsageSeries,
  children: UsageSeries['children']
): CsvCell[][] => {
  const kind = series.workspace ? 'Space' : 'Workspace';
  return [
    [
      kind,
      'ID',
      'Period from (UTC)',
      'Period to (UTC)',
      'Attachments',
      'Attachments (bytes)',
      'In external storage (bytes)',
      'Items',
      'Text and fields (bytes)',
      'History (bytes)',
      'Sent (bytes)',
      'Received (bytes)',
    ],
    ...children.map(({ capacity, ...row }) => [
      scopeLabel(row, kind),
      row.id,
      csvTime(series.from),
      csvTime(series.to),
      capacity?.files,
      capacity?.fileBytes,
      capacity?.movedFileBytes,
      capacity?.nodes,
      capacity && capacity.nodeBytes + capacity.documentBytes,
      capacity?.historyBytes,
      row.txBytes,
      row.rxBytes,
    ]),
  ];
};

type Scope = { workspaceId?: string; spaceId?: string };

const Trends = ({ accountId }: { accountId: string }) => {
  const [range, setRange] = useState<UsageRange>('7d');
  const [scope, setScope] = useState<Scope>({});
  const query = useQuery(
    { type: 'server.usage.series', accountId, range, ...scope },
    {
      retry: false,
      refetchInterval: 300_000,
      placeholderData: (previous) => previous,
    }
  );
  const series = query.data;
  const charts = series && fillBuckets(series);
  const hourly = series?.minutes === 60;
  const moved = series?.capacity.some((row) => row.movedFileBytes > 0);
  const children = series?.children.toSorted((a, b) => {
    const stored = (child: typeof a) =>
      child.capacity
        ? child.capacity.fileBytes +
          child.capacity.nodeBytes +
          child.capacity.documentBytes +
          child.capacity.historyBytes
        : -1;
    return stored(b) - stored(a) || b.txBytes - a.txBytes;
  });
  const child = series?.workspace ? 'Space' : 'Workspace';
  const first = series?.capacity[0];
  const last = series?.capacity.at(-1);
  const crumb = 'underline-offset-4 hover:underline';
  return (
    <section className="space-y-4" aria-label="Usage over time">
      <div className="space-y-1">
        <h4 className="text-lg font-semibold">
          Content and traffic by Workspace
        </h4>
        <p className="text-xs text-muted-foreground">
          Sizes are counted in the database every hour. Traffic is counted by
          the application: only the content of signed-in requests, without the
          files of the web app, headers and encryption.
        </p>
      </div>
      <RangePicker range={range} onChange={setRange} />
      <nav
        aria-label="Usage level"
        className="flex flex-wrap items-center gap-1.5 text-sm"
      >
        <button type="button" className={crumb} onClick={() => setScope({})}>
          All Workspaces
        </button>
        {series?.workspace && (
          <>
            <span aria-hidden>/</span>
            <button
              type="button"
              className={crumb}
              onClick={() => setScope({ workspaceId: series.workspace!.id })}
            >
              {scopeLabel(series.workspace, 'Workspace')}
            </button>
          </>
        )}
        {series?.space && (
          <>
            <span aria-hidden>/</span>
            <span>{scopeLabel(series.space, 'Space')}</span>
          </>
        )}
      </nav>
      {query.isError && <p role="alert">Could not load usage over time.</p>}
      {charts && (
        <div
          className={cn(
            'space-y-6',
            query.isPlaceholderData && 'opacity-60 transition-opacity'
          )}
        >
          <UsageChart
            title="Attachments"
            series={
              moved
                ? ['On this server', 'In external storage']
                : ['Attachments']
            }
            buckets={
              moved
                ? charts.attachments
                : charts.attachments.map(({ at, values }) => ({
                    at,
                    values: values && values.slice(0, 1),
                  }))
            }
            format={size}
            hourly={hourly}
          />
          {first && last && first !== last && (
            <p className="text-sm">
              Attachments went from {first.files.toLocaleString()} files (
              {size(first.fileBytes)}) to {last.files.toLocaleString()} files (
              {size(last.fileBytes)}) between{' '}
              {new Date(first.at).toLocaleString()} and{' '}
              {new Date(last.at).toLocaleString()}.
            </p>
          )}
          <UsageChart
            title="Text and history"
            series={['Text and fields', 'History']}
            buckets={charts.content}
            format={size}
            hourly={hourly}
          />
          <UsageChart
            title={hourly ? 'Traffic an hour' : 'Traffic a day'}
            series={['Sent to people', 'Received']}
            buckets={charts.transfer}
            format={size}
            hourly={hourly}
          />
          <p className="text-xs text-muted-foreground">
            Gray means there is no record, not zero. The latest column is still
            filling.{!hourly && ' Days are counted in UTC.'}
          </p>
        </div>
      )}
      {series && children && !series.space && (
        <div className="overflow-x-auto">
          <table className="w-full whitespace-nowrap text-left text-sm">
            <thead>
              <tr className="text-muted-foreground">
                <th className="py-1 font-normal">{child}</th>
                <th className="py-1 pl-3 text-right font-normal">
                  Attachments
                </th>
                <th className="py-1 pl-3 text-right font-normal">Text</th>
                <th className="py-1 pl-3 text-right font-normal">History</th>
                <th className="py-1 pl-3 text-right font-normal">Sent</th>
                <th className="py-1 pl-3 text-right font-normal">Received</th>
              </tr>
            </thead>
            <tbody>
              {children.map((row) => {
                const name = scopeLabel(row, child);
                const cells = [
                  row.capacity?.fileBytes,
                  row.capacity &&
                    row.capacity.nodeBytes + row.capacity.documentBytes,
                  row.capacity?.historyBytes,
                  row.txBytes,
                  row.rxBytes,
                ];
                return (
                  <tr key={row.id} className="border-t">
                    <td className="max-w-60 truncate py-1.5 pr-2">
                      <button
                        type="button"
                        className="underline-offset-4 hover:underline"
                        onClick={() =>
                          setScope(
                            series.workspace
                              ? {
                                  workspaceId: series.workspace.id,
                                  spaceId: row.id,
                                }
                              : { workspaceId: row.id }
                          )
                        }
                      >
                        {name}
                      </button>
                    </td>
                    {cells.map((value, index) => (
                      <td
                        key={index}
                        className="py-1.5 pl-3 text-right tabular-nums"
                      >
                        {value === undefined || value === null
                          ? '–'
                          : size(value)}
                      </td>
                    ))}
                  </tr>
                );
              })}
              {children.length === 0 && (
                <tr className="border-t">
                  <td colSpan={6} className="py-1.5 text-muted-foreground">
                    Nothing recorded for a {child} yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <Button
            className="mt-2"
            variant="outline"
            size="sm"
            onClick={() =>
              saveCsv(
                `usage-by-${child.toLowerCase()}-${range}`,
                scopesCsv(series, children)
              )
            }
          >
            Export table
          </Button>
          <p className="mt-2 text-xs text-muted-foreground">
            Sizes are the latest sample. Traffic is the total for the period.
            {children.some((row) => row.hidden) &&
              ' The name of a Space that you cannot open is hidden.'}
            {series.workspace &&
              ' Chats and traffic that belongs to no single Space count only toward the Workspace.'}
          </p>
        </div>
      )}
    </section>
  );
};

export const ServerUsage = ({ accountId }: { accountId: string }) => {
  const query = useQuery(
    { type: 'server.usage', accountId },
    { retry: false, refetchInterval: 300_000 }
  );
  const overview = query.data;
  const empty = overview?.recordingSince === null;
  return (
    <section className="space-y-6 border-b pb-6">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-xl font-semibold">Server usage</h3>
          <p className="text-sm text-muted-foreground">
            Only what this Tsuzunowa uses. Anything else on the same server is
            left out.
          </p>
        </div>
        <Button variant="outline" onClick={() => void query.refetch()}>
          Refresh
        </Button>
      </div>
      {query.isError && <p role="alert">Could not load usage.</p>}
      {overview && (
        <>
          {!overview.enabled && (
            <p role="status" className="rounded-md border p-3 text-sm">
              {empty
                ? 'This server is not keeping a record yet. The sizes and the free space below are measured now. Traffic, CPU and memory need a record.'
                : 'This server stopped keeping a record. The history below ends when that happened.'}{' '}
              To start, the person who set up the server turns on usage
              recording with <code>TSUZUNOWA_USAGE_ENABLED=true</code> and
              restarts the server. Time before that stays without a record.
            </p>
          )}
          {overview.enabled && empty && (
            <p role="status" className="rounded-md border p-3 text-sm">
              Recording has just started. The first numbers appear within a few
              minutes. There is no record of the time before.
            </p>
          )}
          {overview.recordingSince && (
            <p className="text-sm text-muted-foreground">
              Recorded since{' '}
              {new Date(overview.recordingSince).toLocaleString()}. There is no
              record of the time before.
            </p>
          )}
          <StorageInUse storage={overview.storage} />
          {overview.chosenLimits.map((limit) => (
            <Limit key={limit.id} limit={limit} />
          ))}
          <FreeSpace disks={overview.disks} unseen={overview.unseen} />
          <ServerMeasurements
            accountId={accountId}
            enabled={overview.enabled}
          />
          {!empty && <RawReadings accountId={accountId} />}
          {!empty && <Trends accountId={accountId} />}
        </>
      )}
    </section>
  );
};
