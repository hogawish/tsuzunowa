import { Fragment, useState } from 'react';

import {
  formatBytes,
  type MeasurePlace,
  type ServerMeasurements as Measurements,
  serverMeasures,
  type ShownUnit,
  type UsageRange,
} from '@colanode/core';
import {
  type CsvCell,
  csvTime,
  saveCsv,
} from '@colanode/ui/components/accounts/usage/csv';
import {
  UsageChart,
  type UsageChartBucket,
} from '@colanode/ui/components/accounts/usage/usage-chart';
import { usageQuery } from '@colanode/ui/components/accounts/usage/usage-query';
import { Button } from '@colanode/ui/components/ui/button';
import { useQuery } from '@colanode/ui/hooks/use-query';
import { cn } from '@colanode/ui/lib/utils';

export const usageRanges: [UsageRange, string][] = [
  ['24h', '24 hours'],
  ['7d', '7 days'],
  ['30d', '30 days'],
  ['1y', '1 year'],
];

export const RangePicker = ({
  range,
  onChange,
}: {
  range: UsageRange;
  onChange: (range: UsageRange) => void;
}) => (
  <div className="flex flex-wrap items-center gap-2">
    {usageRanges.map(([value, label]) => (
      <Button
        key={value}
        size="sm"
        variant={range === value ? 'secondary' : 'ghost'}
        aria-pressed={range === value}
        onClick={() => onChange(value)}
      >
        {label}
      </Button>
    ))}
  </div>
);

const places: Record<MeasurePlace, { title: string; detail: string }> = {
  people: {
    title: 'Traffic with people',
    detail:
      'Counted on the connections that the application accepted, which normally come from the proxy. Leaves out the database, moves to external storage, the files of the web app, and what the network adds to each packet.',
  },
  appContainer: {
    title: 'Application container',
    detail:
      'Counted by the operating system. Network is everything together: people, the database, Valkey and external storage.',
  },
  databaseContainer: {
    title: 'Database container',
    detail:
      'Counted by the operating system, read through the database. Network is mostly the application, and also backups.',
  },
  valkey: {
    title: 'Valkey',
    detail: 'Counted by Valkey, which holds the job queue and upload state.',
  },
  database: {
    title: 'Database',
    detail:
      'Counted by PostgreSQL. What is not in its own cache can still come from memory instead of the disk.',
  },
  application: {
    title: 'Application',
    detail:
      'Counted by the application. Only numbers are kept, not who was connected.',
  },
  storage: {
    title: 'Storage',
    detail:
      'The sizes at the top of this page over time. Attachments have the size they were uploaded with.',
  },
};

/** Why there may be nothing, for the measures with a usual reason. */
const reasons: [prefix: string, reason: string][] = [
  ['app.', 'The application does not run in a container, or it was not read.'],
  [
    'db.',
    'The database does not run in a container, or its account may not read this.',
  ],
  ['valkey.', 'It could not be asked.'],
  [
    'storage.uploading',
    'Object storage does not tell how much of an upload has arrived.',
  ],
  ['database.wal', 'The database account may not read this.'],
  ['database.connections', 'The database account may not read this.'],
  ['database.active', 'The database account may not read this.'],
];

const number = (value: number) =>
  value.toLocaleString(
    undefined,
    value < 100 ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 0 }
  );

export const formatMeasure = (value: number, unit: ShownUnit) => {
  switch (unit) {
    case 'bytes':
      return formatBytes(Math.round(value), 1);
    case 'bytes/s':
      return formatBytes(Math.round(value), 1) + '/s';
    case 'count':
      return number(value);
    case 'per second':
      return number(value) + '/s';
    default:
      return number(value) + ' ' + unit;
  }
};

const when = (at: string) =>
  new Date(at).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
const day = (at: string) =>
  new Date(at).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });

const interval = (seconds: number) =>
  seconds < 60 ? `Every ${seconds} seconds` : `Every ${seconds / 60} minutes`;

type Row = Measurements['measures'][number];

export const summaryCsv = ({
  from,
  to,
  measures,
}: Measurements): CsvCell[][] => [
  [
    'Counted in',
    'Measure',
    'Unit',
    'Read every (s)',
    'Recorded since (UTC)',
    'Period from (UTC)',
    'Period to (UTC)',
    'Latest',
    'Latest read at (UTC)',
    'Average',
    'Total',
    'Unit of the total',
    '95th percentile of readings',
    'Last reading at or above it (UTC)',
    'Highest',
    'Highest at (UTC)',
    'Limit now',
  ],
  ...measures.flatMap((row) => {
    const measure = serverMeasures[row.id];
    if (!measure) return [];
    return [
      [
        places[measure.place].title,
        measure.label,
        measure.shown,
        measure.every,
        csvTime(row.since) ?? 'No record',
        csvTime(from),
        csvTime(to),
        row.latest,
        csvTime(row.latestAt),
        row.average,
        row.total,
        row.total === null ? null : measure.unit,
        row.p95,
        csvTime(row.p95At),
        row.peak,
        csvTime(row.peakAt),
        row.limit,
      ],
    ];
  }),
];

const Values = ({ row, unit }: { row: Row; unit: ShownUnit }) => {
  const cell = (value: number | null, detail?: string | null | false) => (
    <td className="py-1.5 pl-3 text-right align-top tabular-nums">
      {value === null ? '–' : formatMeasure(value, unit)}
      {detail && (
        <span className="block text-xs text-muted-foreground">{detail}</span>
      )}
    </td>
  );
  return (
    <>
      {cell(row.latest, row.latestAt && when(row.latestAt))}
      {cell(
        row.average,
        row.total !== null &&
          unit === 'bytes/s' &&
          formatMeasure(row.total, 'bytes') + ' in total'
      )}
      {cell(row.p95, row.p95At && when(row.p95At))}
      {cell(row.peak, row.peakAt && when(row.peakAt))}
      {cell(row.limit)}
    </>
  );
};

const History = ({
  accountId,
  range,
  measure: id,
}: {
  accountId: string;
  range: UsageRange;
  measure: string;
}) => {
  const query = useQuery(
    { type: 'server.measurements.points', accountId, range, measure: id },
    usageQuery
  );
  const measure = serverMeasures[id]!;
  const { data } = query;
  if (query.isError)
    return <p role="alert">Could not load the history of this measure.</p>;
  if (!data) return null;
  const found = new Map(data.points.map((point) => [point.at, point]));
  const buckets: UsageChartBucket[] = [];
  const width = data.minutes * 60_000;
  for (
    let at = Math.floor(Date.parse(data.from) / width) * width;
    at < Date.parse(data.to);
    at += width
  ) {
    const key = new Date(at).toISOString();
    const point = found.get(key);
    buckets.push({
      at: key,
      values: point ? [point.average, point.peak] : null,
    });
  }
  return (
    <>
      <UsageChart
        title={`${measure.label}, ${places[measure.place].title.toLowerCase()}`}
        series={['Average', 'Highest']}
        buckets={buckets}
        format={(value) => formatMeasure(value, measure.shown)}
        hourly={data.minutes === 60}
        overlap
      />
      <p className="text-xs text-muted-foreground">
        Worked out from the readings of each{' '}
        {data.minutes === 60 ? 'hour' : 'day'}, for the same period as the
        table. The first and the last column can be a part of one. Gray means
        there is no record, not zero.
        {data.minutes !== 60 && ' Days are counted in UTC.'}
      </p>
    </>
  );
};

export const HowToRecord = () => (
  <>
    To start, the person who set up the server sets{' '}
    <code>TSUZUNOWA_USAGE_ENABLED=true</code> and restarts the server. Time
    before that stays without a record.
  </>
);

export const ServerMeasurements = ({
  accountId,
  enabled,
}: {
  accountId: string;
  enabled: boolean;
}) => {
  const [range, setRange] = useState<UsageRange>('7d');
  const [chosen, setChosen] = useState<string>();
  const query = useQuery(
    { type: 'server.measurements', accountId, range },
    {
      ...usageQuery,
      placeholderData: (previous) => previous,
    }
  );
  const { data } = query;
  const rows = (data?.measures ?? []).filter((row) => serverMeasures[row.id]);
  const recorded = rows.filter((row) => row.average !== null);
  // A table of nothing would not tell why there is nothing.
  if (
    data &&
    !enabled &&
    !recorded.length &&
    rows.every((row) => row.since === null)
  )
    return (
      <section className="space-y-2" aria-label="Server measurements">
        <h4 className="text-lg font-semibold">Load</h4>
        <p className="text-sm text-muted-foreground">
          Traffic, CPU and memory are not shown, because usage recording is off.{' '}
          <HowToRecord />
        </p>
      </section>
    );
  const shown =
    recorded.find((row) => row.id === chosen) ??
    recorded.find((row) => row.id === 'traffic.sent') ??
    recorded[0];
  return (
    <section className="space-y-4" aria-label="Server measurements">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-lg font-semibold">Load</h4>
        <Button
          variant="outline"
          size="sm"
          disabled={!data}
          onClick={() =>
            data && saveCsv(`server-measurements-${range}`, summaryCsv(data))
          }
        >
          Export table
        </Button>
      </div>
      <RangePicker range={range} onChange={setRange} />
      {query.isError && <p role="alert">Could not load measurements.</p>}
      {data && (
        <p className="text-sm text-muted-foreground">
          {new Date(data.from).toLocaleString()} to{' '}
          {new Date(data.to).toLocaleString()}
        </p>
      )}
      {data && (
        <div
          className={cn(
            'space-y-6',
            query.isPlaceholderData && 'opacity-60 transition-opacity'
          )}
        >
          {shown && (
            <div className="space-y-2">
              <History
                key={range + shown.id}
                accountId={accountId}
                range={range}
                measure={shown.id}
              />
            </div>
          )}
          <div className="overflow-x-auto">
            <table className="w-full min-w-160 text-left text-sm">
              <thead>
                <tr className="whitespace-nowrap text-muted-foreground">
                  <th className="py-1 font-normal">Measure</th>
                  <th className="py-1 pl-3 text-right font-normal">Latest</th>
                  <th className="py-1 pl-3 text-right font-normal">Average</th>
                  <th className="py-1 pl-3 text-right font-normal">
                    95% of readings
                  </th>
                  <th className="py-1 pl-3 text-right font-normal">Highest</th>
                  <th className="py-1 pl-3 text-right font-normal">Limit</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(places).map(([place, { title, detail }]) => (
                  <Fragment key={place}>
                    <tr className="border-t">
                      <th colSpan={6} className="pt-4 pb-1.5 font-medium">
                        {title}
                        <span className="block text-xs font-normal text-muted-foreground">
                          {detail}
                        </span>
                      </th>
                    </tr>
                    {rows.map((row) => {
                      const measure = serverMeasures[row.id]!;
                      if (measure.place !== place) return null;
                      const reason = reasons.find(([prefix]) =>
                        row.id.startsWith(prefix)
                      )?.[1];
                      return (
                        <tr
                          key={row.id}
                          className={cn('border-t', {
                            'bg-muted/50': row === shown,
                          })}
                        >
                          <td className="py-1.5 pr-2 align-top">
                            {row.average === null ? (
                              measure.label
                            ) : (
                              <button
                                type="button"
                                aria-pressed={row === shown}
                                className="text-left underline-offset-4 hover:underline"
                                onClick={() => setChosen(row.id)}
                              >
                                {measure.label}
                              </button>
                            )}
                            {row.since && (
                              <span className="block text-xs text-muted-foreground">
                                {interval(measure.every)}, since{' '}
                                {day(row.since)}
                              </span>
                            )}
                          </td>
                          {row.average === null ? (
                            <td
                              colSpan={5}
                              className="py-1.5 pl-3 text-right align-top text-muted-foreground"
                            >
                              {row.since
                                ? 'No record in this period.'
                                : enabled
                                  ? `Not measured. ${reason ?? ''}`
                                  : 'No record. Usage recording is off.'}
                            </td>
                          ) : (
                            <Values row={row} unit={measure.shown} />
                          )}
                        </tr>
                      );
                    })}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-muted-foreground">
            Everything here is worked out from the readings. A counter such as
            network or CPU becomes a rate: what was counted between two
            readings, divided by the seconds between them. Average: all of the
            period. 95% of readings: 95% of the readings were at or below this,
            and the time is the last one at or above it. Highest: the highest
            single reading. Latest: the last reading when this page was loaded
            or refreshed, up to two minutes before. Its traffic is zero when
            nothing was loaded or changed in those seconds, also while the app
            is open. Limit: the most that the container or the database may use
            now.
            {range === '1y' &&
              ' A year is worked out from its days, which do not give a 95% value.'}
          </p>
        </div>
      )}
    </section>
  );
};
