import type { NotionPageComparison, NotionPageTextRun } from '@colanode/core';

import { changedSpan } from './notion-page-text';
export type Region = NonNullable<
  NotionPageComparison['page']['rows'][number]['local']
>;
const backgrounds: Record<string, string> = {
  gray: 'bg-muted',
  brown: 'bg-orange-900/10 dark:bg-orange-300/10',
  orange: 'bg-orange-400/15',
  yellow: 'bg-yellow-400/15',
  green: 'bg-green-400/15',
  blue: 'bg-blue-400/15',
  purple: 'bg-purple-400/15',
  pink: 'bg-pink-400/15',
  red: 'bg-red-400/15',
};
function background(key?: string | null) {
  const color = key?.replace(/_background$/, '');
  return color && Object.hasOwn(backgrounds, color) ? backgrounds[color] : '';
}
const colors: Record<string, string> = {
  gray: 'text-muted-foreground',
  brown: 'text-orange-950 dark:text-orange-200',
  orange: 'text-orange-900 dark:text-orange-200',
  yellow: 'text-yellow-900 dark:text-yellow-200',
  green: 'text-green-900 dark:text-green-200',
  blue: 'text-blue-900 dark:text-blue-200',
  purple: 'text-purple-900 dark:text-purple-200',
  pink: 'text-pink-900 dark:text-pink-200',
  red: 'text-red-900 dark:text-red-200',
};
function Run({
  run,
  start,
  end,
}: {
  run: NotionPageTextRun;
  start: number;
  end: number;
}) {
  const m = run.marks ?? [];
  return (
    <span
      className={[
        m.includes('bold') && 'font-bold',
        m.includes('italic') && 'italic',
        (run.href || m.includes('underline')) && 'underline',
        m.includes('strike') && 'line-through',
        m.includes('code') && 'rounded bg-muted px-1 font-mono',
        background(run.highlight),
        run.color && Object.hasOwn(colors, run.color) && colors[run.color],
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {start < end ? (
        <>
          {run.text.slice(0, start)}
          <mark className="rounded-sm bg-amber-300/50 font-semibold text-inherit dark:bg-amber-600/40">
            {run.text.slice(start, end)}
          </mark>
          {run.text.slice(end)}
        </>
      ) : (
        run.text
      )}
    </span>
  );
}

export function RegionContent({
  region,
  other,
  ordinal,
}: {
  region: Region;
  other?: string;
  ordinal: number;
}) {
  const { text, depth, runs } = region;
  const parts =
    runs.length && runs.map((r) => r.text).join('') === text
      ? runs
      : [{ text: text || '\u00a0' }];
  const highlight = !!other && other !== text;
  const { start, end } = changedSpan(text, other ?? null);
  let offset = 0;
  const kind = region.kind.replace(/[-_ ]/g, '').toLowerCase();
  const framed =
    /image|video|audio|file|attachment|database|childpage|table|embed|bookmark|pdf|linktopage/.test(
      kind
    );
  const heading = /heading|^h[123]$/.test(kind);
  const callout = /callout|container/.test(kind);
  const style = framed
    ? 'rounded-md border border-dashed bg-muted/50 p-3'
    : heading
      ? /1$/.test(kind)
        ? 'pt-3 text-xl font-semibold'
        : /3$/.test(kind)
          ? 'pt-2 font-semibold'
          : 'pt-2 text-lg font-semibold'
      : callout
        ? 'rounded-md p-3'
        : /quote/.test(kind)
          ? 'border-l-2 border-current pl-3 italic'
          : /code/.test(kind)
            ? 'rounded-md bg-muted p-3 font-mono text-xs'
            : '';
  const prefix =
    region.icon ??
    (kind.includes('todo') || kind.includes('task')
      ? region.checked
        ? '☑'
        : '☐'
      : /number|ordered/.test(kind)
        ? ordinal + '.'
        : /bullet|listitem/.test(kind)
          ? '•'
          : kind.includes('toggle')
            ? '▸'
            : '');
  return (
    <span
      style={{ marginInlineStart: Math.min(depth, 5) * 10 }}
      className={[
        'block whitespace-pre-wrap [overflow-wrap:anywhere]',
        style,
        background(region.background) || (callout ? 'bg-muted' : ''),
      ].join(' ')}
    >
      {framed && (
        <span className="block text-xs font-medium text-muted-foreground">
          {region.kind}
        </span>
      )}
      {prefix && (
        <span aria-hidden className="mr-2">
          {prefix}
        </span>
      )}
      {kind === 'divider' ? (
        <span className="my-2 block border-t" />
      ) : (
        <bdi>
          {parts.map((run, i) => {
            const base = offset;
            offset += run.text.length;
            return (
              <Run
                key={i}
                run={run}
                start={Math.max(0, start - base)}
                end={
                  highlight
                    ? Math.min(run.text.length, text.length - end - base)
                    : 0
                }
              />
            );
          })}
        </bdi>
      )}
      {!region.supported && (
        <span className="ml-2 text-xs text-muted-foreground">View only</span>
      )}
    </span>
  );
}
