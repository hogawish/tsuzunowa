import { AlertTriangle } from 'lucide-react';
import { useState } from 'react';

import {
  formatBytes,
  type UsageLimit,
  type UsageOverview,
  type UsageRange,
  type UsageScopeName,
  type UsageSeries,
} from '@colanode/core';
import { CostEstimate } from '@colanode/ui/components/accounts/usage/cost-estimate';
import {
  UsageChart,
  type UsageChartBucket,
} from '@colanode/ui/components/accounts/usage/usage-chart';
import { Button } from '@colanode/ui/components/ui/button';
import { useQuery } from '@colanode/ui/hooks/use-query';
import { cn } from '@colanode/ui/lib/utils';

const ranges: [UsageRange, string][] = [
  ['24h', '24 hours'],
  ['7d', '7 days'],
  ['30d', '30 days'],
  ['1y', '1 year'],
];

const size = (bytes: number) => formatBytes(Math.round(bytes), 1);

const limitLabels: Record<UsageLimit['id'], string> = {
  disk: 'Disk that holds attachments',
  attachments: 'Attachment limit',
  database: 'Database limit',
};

const reachText = ({ usedPercent, reach }: UsageLimit) => {
  if (usedPercent >= 100) return 'The limit has been reached.';
  if (!reach) return 'A forecast needs at least two days of records.';
  if (!reach.earliest)
    return 'Not on course to fill up at the recorded growth.';
  const day = (at: string) =>
    new Date(at).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  if (!reach.latest)
    return `Could be full around ${day(reach.earliest)}, or much later: growth has varied.`;
  return day(reach.earliest) === day(reach.latest)
    ? `Full around ${day(reach.earliest)} at the recorded growth.`
    : `Full between ${day(reach.earliest)} and ${day(reach.latest)} at the recorded growth.`;
};

const Limit = ({ limit, split }: { limit: UsageLimit; split: boolean }) => {
  const over = limit.level !== 'ok';
  return (
    <div
      role={over ? 'alert' : undefined}
      className={cn('space-y-2 rounded-md border p-3 text-sm', {
        'border-[#fbb315]': limit.level === 'warning',
        'border-destructive': limit.level === 'critical',
      })}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="flex items-center gap-1.5 font-medium">
          {over && <AlertTriangle className="size-4" aria-hidden />}
          {limitLabels[limit.id]}
          {over &&
            (limit.level === 'critical' ? ': almost full' : ': filling up')}
        </span>
        <span className="tabular-nums">
          {size(limit.usedBytes)} of {size(limit.limitBytes)} (
          {Math.floor(limit.usedPercent)}%)
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div
          className={cn('h-full rounded-full bg-[#257de0] dark:bg-[#338ced]', {
            'bg-[#fbb315] dark:bg-[#fbb315]': limit.level === 'warning',
            'bg-destructive dark:bg-destructive': limit.level === 'critical',
          })}
          style={{ width: `${Math.min(100, limit.usedPercent)}%` }}
        />
      </div>
      <p className="text-muted-foreground">
        {reachText(limit)}
        {limit.id === 'disk' &&
          ` This counts ${split ? 'the attachments that stay on this server' : 'attachments'} and the database together. If the database is on another disk, it takes longer.`}
      </p>
    </div>
  );
};

const Now = ({ overview }: { overview: UsageOverview }) => {
  const { current, database, attachments } = overview;
  const tiles: [string, string, string?][] = [
    ...((attachments
      ? [
          [
            'Attachments on this server',
            size(attachments.serverBytes),
            `${attachments.serverFiles.toLocaleString()} files, measured now${
              attachments.keptCopyBytes > 0
                ? `. Copies of moved files that are still here take up ${size(attachments.keptCopyBytes)} more`
                : ''
            }`,
          ],
          [
            'Attachments in external storage',
            size(attachments.movedBytes),
            `${attachments.movedFiles.toLocaleString()} files, measured now`,
          ],
        ]
      : [
          [
            'Attachments',
            current ? size(current.fileBytes) : 'Not recorded',
            current ? `${current.files.toLocaleString()} files` : undefined,
          ],
        ]) as [string, string, string?][]),
    [
      'Text and fields',
      current
        ? size(current.nodeBytes + current.documentBytes)
        : 'Not recorded',
      current
        ? `${current.nodes.toLocaleString()} items, ${current.records.toLocaleString()} of them database rows`
        : undefined,
    ],
    ['History', current ? size(current.historyBytes) : 'Not recorded'],
    [
      'Whole database',
      size(database.bytes),
      `Measured now, ${size(database.indexBytes)} of it indexes`,
    ],
  ];
  return (
    <dl
      className={`grid gap-3 sm:grid-cols-2 ${attachments ? 'lg:grid-cols-3' : 'lg:grid-cols-4'}`}
    >
      {tiles.map(([label, value, detail]) => (
        <div key={label} className="rounded-md border p-3">
          <dt className="text-sm text-muted-foreground">{label}</dt>
          <dd className="text-lg font-semibold">{value}</dd>
          {detail && (
            <dd className="text-xs text-muted-foreground">{detail}</dd>
          )}
        </div>
      ))}
    </dl>
  );
};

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
  const crumb = 'underline-offset-4 hover:underline';
  return (
    <section className="space-y-4" aria-label="Usage over time">
      <div className="flex flex-wrap items-center gap-2">
        {ranges.map(([value, label]) => (
          <Button
            key={value}
            size="sm"
            variant={range === value ? 'secondary' : 'ghost'}
            aria-pressed={range === value}
            onClick={() => setRange(value)}
          >
            {label}
          </Button>
        ))}
      </div>
      <nav
        aria-label="Usage level"
        className="flex flex-wrap items-center gap-1.5 text-sm"
      >
        <button type="button" className={crumb} onClick={() => setScope({})}>
          Whole server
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
            Gray means nothing was recorded, not zero. The latest column is
            still filling.{!hourly && ' Days are counted in UTC.'}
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
          <h3 className="text-xl font-semibold">Usage and cost</h3>
          {overview?.current && (
            <p className="text-sm text-muted-foreground">
              Last sampled{' '}
              {new Date(overview.current.sampledAt).toLocaleString()}
            </p>
          )}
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
                ? 'Usage recording is off, so there is no history to show.'
                : 'Usage recording is off. The history below ends when it was turned off.'}{' '}
              Set <code>TSUZUNOWA_USAGE_ENABLED=true</code> on the server and
              restart it to record.
            </p>
          )}
          {overview.enabled && empty && (
            <p role="status" className="rounded-md border p-3 text-sm">
              Usage recording is on, but nothing has been recorded yet. The
              first sample usually appears within a few minutes.
            </p>
          )}
          {overview.limits.length > 0 && (
            <div className="space-y-3">
              {overview.limits.map((limit) => (
                <Limit
                  key={limit.id}
                  limit={limit}
                  split={!!overview.attachments}
                />
              ))}
            </div>
          )}
          {!overview.storage.disk && (
            <p className="text-sm text-muted-foreground">
              {overview.storage.type === 'file'
                ? 'Free disk space could not be read.'
                : 'Attachments are in object storage, so there is no disk to check.'}
            </p>
          )}
          <Now overview={overview} />
          {!empty && <Trends accountId={accountId} />}
          <CostEstimate accountId={accountId} overview={overview} />
        </>
      )}
    </section>
  );
};
