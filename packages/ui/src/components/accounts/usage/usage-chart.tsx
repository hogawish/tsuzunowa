import { useState } from 'react';

import { cn } from '@colanode/ui/lib/utils';

export type UsageChartBucket = {
  at: string;
  /** Null when nothing was measured, which is not the same as zero. */
  values: number[] | null;
};

const colors = [
  {
    fill: 'fill-[#257de0] dark:fill-[#338ced]',
    swatch: 'bg-[#257de0] dark:bg-[#338ced]',
  },
  {
    fill: 'fill-[#f47230] dark:fill-[#e76624]',
    swatch: 'bg-[#f47230] dark:bg-[#e76624]',
  },
];

const steps = [
  1, 2, 4, 6, 8, 10, 20, 40, 60, 80, 100, 200, 400, 600, 800, 1024,
];

/** The top of the axis: a round number in the unit that the values use. */
export const axisTop = (max: number) => {
  let unit = 1;
  while (max / unit > 1024) unit *= 1024;
  return steps.find((step) => step * unit >= max)! * unit;
};

const height = 100;

export const UsageChart = ({
  title,
  series,
  buckets,
  format,
  hourly,
  overlap = false,
}: {
  title: string;
  series: string[];
  buckets: UsageChartBucket[];
  format: (value: number) => string;
  hourly: boolean;
  /** Draw a larger value behind a smaller one instead of on top of it. */
  overlap?: boolean;
}) => {
  const [active, setActive] = useState<number>();
  const total = (bucket: UsageChartBucket) =>
    (bucket.values ?? []).reduce(
      (sum, value) => (overlap ? Math.max(sum, value) : sum + value),
      0
    );
  const top = axisTop(Math.max(...buckets.map(total), 1));
  const when = (at: string) =>
    hourly
      ? new Date(at).toLocaleString(undefined, {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
      : new Date(at).toLocaleDateString(undefined, {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
          timeZone: 'UTC',
        });
  const shown = active === undefined ? undefined : buckets[active];
  const last = buckets.findLast((bucket) => bucket.values !== null);
  // Leave a gap between columns only while they are wide enough to show it.
  const width = buckets.length > 100 ? 1 : 0.8;
  const measured = buckets.filter((bucket) => bucket.values !== null);

  return (
    <figure className="min-w-0 space-y-2">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm">
        <span className="font-medium">{title}</span>
        {series.length > 1 && (
          <span className="flex gap-3 text-xs text-muted-foreground">
            {series.map((name, index) => (
              <span key={name} className="flex items-center gap-1">
                <span className={cn('size-2', colors[index]?.swatch)} />
                {name}
              </span>
            ))}
          </span>
        )}
      </figcaption>
      <div className="flex gap-2">
        <div className="relative min-w-0 flex-1">
          <svg
            role="img"
            aria-label={
              last?.values
                ? `${title}. Latest: ${series
                    .map((name, i) => `${name} ${format(last.values![i] ?? 0)}`)
                    .join(', ')}.`
                : `${title}. No record in this period.`
            }
            viewBox={`0 0 ${buckets.length} ${height}`}
            preserveAspectRatio="none"
            className="block h-32 w-full border-b"
            onPointerLeave={() => setActive(undefined)}
            onPointerMove={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              const index = Math.floor(
                ((event.clientX - box.left) / box.width) * buckets.length
              );
              setActive(Math.min(buckets.length - 1, Math.max(0, index)));
            }}
          >
            {[0, 0.5].map((position) => (
              <line
                key={position}
                x1={0}
                x2={buckets.length}
                y1={position * height}
                y2={position * height}
                className="stroke-border"
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {buckets.map((bucket, index) => {
              if (!bucket.values)
                return (
                  <rect
                    key={bucket.at}
                    data-gap
                    x={index}
                    y={0}
                    width={1}
                    height={height}
                    className="fill-muted"
                  />
                );
              let y = height;
              const drawn = bucket.values.map((value, i) => ({ value, i }));
              if (overlap) drawn.reverse();
              return (
                <g
                  key={bucket.at}
                  opacity={active === undefined || active === index ? 1 : 0.55}
                >
                  {drawn.map(({ value, i }) => {
                    const size = (value / top) * height;
                    y = (overlap ? height : y) - size;
                    return (
                      <rect
                        key={series[i]}
                        x={index + (1 - width) / 2}
                        y={y}
                        width={width}
                        height={size}
                        className={colors[i]?.fill}
                      />
                    );
                  })}
                </g>
              );
            })}
          </svg>
          {shown && active !== undefined && (
            <div
              className={cn(
                'pointer-events-none absolute top-0 z-10 rounded-md border bg-popover px-2 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-sm',
                active > buckets.length / 2 ? '-translate-x-full' : ''
              )}
              style={{ left: `${((active + 0.5) / buckets.length) * 100}%` }}
            >
              <p className="text-muted-foreground">{when(shown.at)}</p>
              {shown.values ? (
                series.map((name, index) => (
                  <p key={name}>
                    <span className="font-medium">
                      {format(shown.values![index] ?? 0)}
                    </span>{' '}
                    <span className="text-muted-foreground">{name}</span>
                  </p>
                ))
              ) : (
                <p>No record</p>
              )}
            </div>
          )}
          <div className="mt-1 flex justify-between text-xs text-muted-foreground">
            <span>{buckets[0] && when(buckets[0].at)}</span>
            <span>{when(buckets.at(-1)!.at)}</span>
          </div>
        </div>
        <div className="flex h-32 w-16 shrink-0 flex-col justify-between text-xs text-muted-foreground tabular-nums">
          <span>{format(top)}</span>
          <span>{format(top / 2)}</span>
          <span>0</span>
        </div>
      </div>
      {measured.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">
            Show as a table
          </summary>
          <div className="mt-2 max-h-60 overflow-auto">
            <table className="w-full text-left tabular-nums">
              <thead>
                <tr>
                  <th className="py-1 font-medium">
                    {hourly ? 'Hour from' : 'Day (UTC)'}
                  </th>
                  {series.map((name) => (
                    <th key={name} className="py-1 font-medium">
                      {name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {measured.toReversed().map((bucket) => (
                  <tr key={bucket.at} className="border-t">
                    <td className="py-1">{when(bucket.at)}</td>
                    {bucket.values!.map((value, index) => (
                      <td key={series[index]} className="py-1">
                        {format(value)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </figure>
  );
};
