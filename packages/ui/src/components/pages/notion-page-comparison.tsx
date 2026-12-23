import { memo, useRef, useState } from 'react';

import type {
  NotionPageComparison,
  NotionPageDifference,
  NotionPagePairStatus,
  NotionPageTransferApi,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';

import { RegionContent, type Region } from './notion-page-document';

export type PickRegion = {
  side: 'local' | 'notion';
  from: Region;
  to?: Region;
  placement: Parameters<NotionPageTransferApi['preview']>[0]['placement'];
  editedText?: string;
};
const labels = { local: 'Tsuzunowa', notion: 'Notion' };
const sides = ['local', 'notion'] as const;
const statuses: Record<NotionPagePairStatus | 'unchanged-difference', string> =
  {
    unbased: 'Different texts',
    same: 'Compared text matches',
    'accepted-difference': 'Different texts · unchanged since baseline',
    'unchanged-difference': 'Different texts · unchanged since last comparison',
    'local-change': 'Changed in Tsuzunowa',
    'notion-change': 'Changed in Notion',
    conflict: 'Conflict · both changed',
    unavailable: 'Unavailable',
  };
export function Differences({ items }: { items: NotionPageDifference[] }) {
  if (!items.length) return null;
  return (
    <details className="my-2 rounded-md border px-3 py-2 text-sm [overflow-wrap:anywhere]">
      <summary className="cursor-pointer font-medium">
        Conversion notes ({items.length})
      </summary>
      <ul className="mt-2 list-disc space-y-1 pl-4">
        {items.map((item, i) => (
          <li key={i}>
            {item.side === 'local'
              ? 'Tsuzunowa · '
              : item.side === 'notion'
                ? 'Notion · '
                : ''}
            {item.message}
          </li>
        ))}
      </ul>
    </details>
  );
}
export const Comparison = memo(function Comparison({
  data,
  selection,
  change,
  canEdit,
  canPush,
}: {
  data: NotionPageComparison;
  selection?: PickRegion;
  change: (next: PickRegion) => void;
  canEdit: boolean;
  canPush: boolean;
}) {
  const page: NotionPageComparison['page'] & {
    reference?: { kind: 'last-comparison'; at: string };
  } = data.page;
  const previous = page.reference?.at;
  const hasReference = page.reference?.kind === 'last-comparison';
  const grid = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState(-1);
  const counters = {
    local: new Map<number, number>(),
    notion: new Map<number, number>(),
  };
  const titleChanged = data.local.title !== data.notion.title;
  const count =
    page.rows.filter((row) => row.change !== 'same').length +
    Number(titleChanged);
  const viewOnly = page.rows.filter(
    (row) => row.local?.supported === false || row.notion?.supported === false
  ).length;
  const complete =
    data.local.complete && data.notion.complete && !page.truncated;
  function jump(step: number) {
    const targets =
      grid.current?.querySelectorAll<HTMLElement>('[data-change]');
    if (!targets?.length) return;
    const index =
      current < 0
        ? step === 1
          ? 0
          : targets.length - 1
        : (current + step + targets.length) % targets.length;
    const target = targets[index]!;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'center' });
    setCurrent(index);
  }
  return (
    <>
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <strong className="text-foreground">
          {complete ? statuses[page.status] : 'Partial comparison'}
        </strong>
        {complete && page.similarity !== null && (
          <span>≈ {Math.floor(page.similarity)}% text similarity</span>
        )}
        {page.structureDifferent && <span>Structure differs</span>}
        {!!viewOnly && (
          <span>
            {viewOnly} view-only {viewOnly === 1 ? 'region' : 'regions'}
          </span>
        )}
        <details>
          <summary className="cursor-pointer underline">
            Comparison scope
          </summary>
          {page.scope} · Text only · {page.localCharacters} /{' '}
          {page.notionCharacters} characters
        </details>
      </div>
      <Differences
        items={[
          ...data.differences,
          ...data.local.differences,
          ...data.notion.differences,
        ]}
      />
      <div className="mb-2 text-xs text-muted-foreground">
        {hasReference ? (
          <>
            Changes since last comparison
            {previous && Number.isFinite(Date.parse(previous)) && (
              <>
                {' '}
                ·{' '}
                <time dateTime={previous}>
                  {new Date(previous).toLocaleString()}
                </time>
              </>
            )}
          </>
        ) : (
          'First comparison'
        )}{' '}
        · Comparison does not imply approval or synchronization.
      </div>
      <div className="sticky top-0 z-10 border-y bg-background">
        <div className="flex flex-wrap items-center justify-between gap-1 py-1 text-xs">
          <span role="status">
            {!canEdit
              ? 'Read-only comparison'
              : !selection
                ? 'Select a source, then a destination on the other page.'
                : selection.to || selection.placement === 'end'
                  ? 'Review the placement below.'
                  : 'Choose a destination in ' +
                    (selection.side === 'local' ? 'Notion' : 'Tsuzunowa') +
                    ' or use the page end.'}
          </span>
          <div className="flex items-center gap-1">
            <span>
              {current >= 0 ? current + 1 + ' / ' : ''}
              {count} {count === 1 ? 'difference' : 'differences'}
              {!complete ? ' shown' : ''}
            </span>
            {count > 0 && (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="Previous difference"
                  onClick={() => jump(-1)}
                >
                  ↑
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="Next difference"
                  onClick={() => jump(1)}
                >
                  ↓
                </Button>
              </>
            )}
          </div>
        </div>
        <div className="hidden grid-cols-2 bg-muted/60 text-xs font-medium sm:grid">
          {sides.map((side) => (
            <span key={side} className="px-4 py-2">
              {labels[side]}
            </span>
          ))}
        </div>
      </div>
      <div ref={grid} className="border-x border-b pb-4">
        <div
          data-change={titleChanged || undefined}
          tabIndex={-1}
          className="grid sm:grid-cols-2 focus-visible:outline-ring"
        >
          {sides.map((side) => (
            <h3
              key={side}
              className={
                'min-w-0 px-4 py-4 text-xl font-semibold sm:even:border-l ' +
                (titleChanged ? 'bg-amber-400/10' : '')
              }
            >
              <span className="block text-xs text-muted-foreground sm:hidden">
                {labels[side]}
              </span>
              <bdi>{data[side].title || 'Untitled'}</bdi>
              {titleChanged && (
                <small className="ml-2 text-xs">Title differs</small>
              )}
            </h3>
          ))}
        </div>
        {page.rows.map((row, i) => {
          const changed = row.change !== 'same';
          return (
            <div
              key={i}
              data-change={changed || undefined}
              tabIndex={-1}
              className="grid border-t sm:grid-cols-2 sm:border-0 focus:outline-2 focus:outline-ring"
            >
              {sides.map((side) => {
                const region = row[side];
                const levels = counters[side];
                let ordinal = 0;
                if (region) {
                  for (const d of levels.keys())
                    if (d > region.depth) levels.delete(d);
                  if (/number|^ordered/i.test(region.kind))
                    ordinal = (levels.get(region.depth) ?? 0) + 1;
                  levels.set(region.depth, ordinal);
                }
                const destination = !!selection && selection.side !== side;
                const active =
                  region &&
                  (destination ? selection?.to : selection?.from)?.id ===
                    region.id;
                const suggested =
                  destination &&
                  !selection.to &&
                  selection.placement !== 'end' &&
                  row[selection.side]?.id === selection.from.id &&
                  region?.supported;
                const name = labels[side];
                const enabled =
                  canEdit &&
                  region?.supported &&
                  (destination || side === 'notion' || canPush);
                const tag = active
                  ? destination
                    ? 'Destination'
                    : 'Source'
                  : suggested
                    ? 'Suggested'
                    : changed
                      ? row.change === 'changed'
                        ? 'Changed'
                        : region
                          ? 'Only here'
                          : 'Absent'
                      : '';
                return (
                  <div
                    key={side}
                    className={
                      'min-w-0 sm:even:border-l ' +
                      (changed
                        ? side === 'local'
                          ? 'bg-amber-400/10'
                          : 'bg-sky-400/10'
                        : '')
                    }
                  >
                    <button
                      type="button"
                      disabled={!enabled}
                      aria-pressed={!!active}
                      aria-label={
                        name +
                        ' ' +
                        (i + 1) +
                        ' · ' +
                        (region?.text || region?.kind || 'Absent') +
                        (tag ? ' · ' + tag : '')
                      }
                      onClick={() => {
                        if (!region || !enabled) return;
                        change(
                          destination
                            ? { ...selection, to: region, placement: 'replace' }
                            : { side, from: region, placement: 'replace' }
                        );
                      }}
                      className={
                        'block h-full w-full border-l-[3px] px-3 py-1.5 text-left leading-relaxed enabled:cursor-pointer enabled:hover:bg-primary/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ' +
                        (active
                          ? 'border-primary bg-primary/10 ring-1 ring-inset ring-primary'
                          : changed
                            ? side === 'local'
                              ? 'border-amber-500'
                              : 'border-sky-500'
                            : 'border-transparent')
                      }
                    >
                      <span className="text-xs font-medium text-muted-foreground sm:hidden">
                        {name}{' '}
                      </span>
                      {tag && (
                        <span className="mr-2 inline-block text-xs font-medium text-muted-foreground">
                          {tag}
                        </span>
                      )}
                      {region && (
                        <RegionContent
                          region={region}
                          ordinal={ordinal}
                          other={
                            row[side === 'local' ? 'notion' : 'local']?.text
                          }
                        />
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </>
  );
});
