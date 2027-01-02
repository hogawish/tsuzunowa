import { ArrowLeft, ArrowRight } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { DatabaseRecordLink } from '@colanode/ui/components/databases/database-record-link';
import { useTimeline } from '@colanode/ui/components/databases/timelines/timeline-context';
import { RecordCardField } from '@colanode/ui/components/records/record-card-field';
import { RecordLockMark } from '@colanode/ui/components/records/record-lock-mark';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useRecord } from '@colanode/ui/contexts/record';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { callerReportsUnsaved } from '@colanode/ui/lib/nodes';
import {
  dragTimelineSpan,
  formatDay,
  formatSpan,
  getTimelineSpan,
  moveTimelineFields,
  type TimelineEdge,
} from '@colanode/ui/lib/timeline';
import { cn } from '@colanode/ui/lib/utils';

// A press that moves less than this is a click, and opens the record.
const DRAG_THRESHOLD = 4;
// Too narrow for a name, or for sides that leave room to grab the middle.
const SHORT_BAR = 28;

export const TimelineRow = ({ barClass }: { barClass?: string }) => {
  const workspace = useWorkspace();
  const view = useDatabaseView();
  const record = useRecord();
  const timeline = useTimeline();
  const { start, days, pixelsPerDay, viewport, nameWidth } = timeline;
  const fieldIds = {
    startFieldId: timeline.startField.id,
    endFieldId: timeline.endField?.id,
  };

  const [drag, setDrag] = useState<{ edge: TimelineEdge; days: number }>();
  const stop = useRef<() => void>(undefined);
  const dragged = useRef(false);
  // A pointer listener outlives its render. Never commit a drag under
  // the previous permissions, account or date field mapping.
  useLayoutEffect(() => {
    setDrag(undefined);
    return () => stop.current?.();
  }, [
    record.id,
    record.canEdit,
    workspace.userId,
    workspace.collections.nodes,
    fieldIds.startFieldId,
    fieldIds.endFieldId,
    pixelsPerDay,
  ]);

  // The dropped bar stays where it was put until the record says so too. A
  // sorted view reads its rows a moment later, and the bar would jump back.
  const saved = JSON.stringify([
    record.fields[fieldIds.startFieldId],
    fieldIds.endFieldId && record.fields[fieldIds.endFieldId],
  ]);
  useEffect(() => {
    if (!stop.current) setDrag(undefined);
  }, [saved]);

  const span = getTimelineSpan(record.fields, fieldIds);
  const shown =
    span && drag ? dragTimelineSpan(span, drag.edge, drag.days) : span;
  const name = record.name || 'Unnamed';

  const beginDrag = (event: React.PointerEvent, edge: TimelineEdge) => {
    if (!record.canEdit || event.button !== 0 || !event.isPrimary) return;
    event.stopPropagation();
    stop.current?.();
    const { clientX, pointerId } = event;
    const from = timeline.getDayAt(clientX);
    let by = 0;
    dragged.current = false;

    const finish = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
      stop.current = undefined;
      // The click that ends a drag comes right after it.
      setTimeout(() => {
        if (!stop.current) dragged.current = false;
      });
    };
    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return;
      if (!dragged.current && Math.abs(move.clientX - clientX) < DRAG_THRESHOLD)
        return;
      dragged.current = true;
      timeline.scrollNearEdge(move.clientX, clientX);
      by = Math.round(timeline.getDayAt(move.clientX) - from);
      setDrag({ edge, days: by });
    };
    const onUp = (up: PointerEvent) => {
      if (up.pointerId !== pointerId) return;
      finish();
      if (by === 0) {
        setDrag(undefined);
        return;
      }
      setTimeout(() => setDrag(undefined), 1500);
      const failed = () => {
        setDrag(undefined);
        toast.error('Could not save the new dates.');
      };
      try {
        const transaction = workspace.collections.nodes.update(
          record.id,
          { metadata: callerReportsUnsaved },
          (draft) => {
            if (draft.type !== 'record') return;
            const changes = moveTimelineFields(
              draft.fields,
              fieldIds,
              edge,
              by
            );
            if (changes) draft.fields = { ...draft.fields, ...changes };
          }
        );
        transaction.isPersisted.promise.catch(failed);
      } catch {
        // A row can disappear before the collection accepts the edit.
        failed();
      }
    };
    const onCancel = () => {
      finish();
      setDrag(undefined);
    };
    const onKey = (key: KeyboardEvent) => {
      if (key.key !== 'Escape') return;
      key.stopPropagation();
      onCancel();
    };
    stop.current = finish;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
  };

  const total = days * pixelsPerDay;
  const left = shown ? (shown.start - start) * pixelsPerDay : 0;
  const right = shown ? (shown.end + 1 - start) * pixelsPerDay : 0;
  const isShort = right - left < SHORT_BAR;
  const isLaidOut = shown && right > 0 && left < total;
  const isBefore = shown && right <= viewport.left;
  const isAfter =
    shown && viewport.width > 0 && left >= viewport.left + viewport.width;

  return (
    <div className="group/timeline-row flex h-full border-b border-border/50">
      <div
        className="sticky left-0 z-20 flex shrink-0 items-center border-r bg-background px-2 text-sm"
        style={{ width: nameWidth }}
      >
        <DatabaseRecordLink
          recordId={record.id}
          className="min-w-0 truncate text-left hover:underline"
        >
          {record.locked && <RecordLockMark />}
          <span title={name}>{name}</span>
        </DatabaseRecordLink>
      </div>
      <div className="relative grow">
        {isLaidOut && (
          <div
            data-testid="timeline-bar"
            title={`${name}\n${formatSpan(shown)}`}
            className={cn(
              'group/timeline-bar absolute inset-y-1 touch-pan-y rounded-md border border-foreground/15 text-xs shadow-xs select-none',
              barClass || 'bg-accent',
              record.canEdit && 'cursor-grab',
              drag && 'z-10 cursor-grabbing ring-2 ring-ring'
            )}
            style={{
              left: Math.max(left, 0),
              width: Math.min(right, total) - Math.max(left, 0),
            }}
            onPointerDown={(event) => beginDrag(event, 'move')}
            onClickCapture={(event) => {
              if (!dragged.current) return;
              dragged.current = false;
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            <DatabaseRecordLink
              recordId={record.id}
              className={cn(
                'flex h-full w-full items-center gap-2 overflow-hidden text-left whitespace-nowrap',
                !isShort && 'px-2'
              )}
            >
              <span className={isShort ? 'sr-only' : undefined}>{name}</span>
              {!isShort &&
                view.fields.map(({ field }) => (
                  <RecordCardField
                    key={field.id}
                    field={field}
                    className="max-w-60 shrink-0"
                  />
                ))}
            </DatabaseRecordLink>
            {record.canEdit && timeline.endField && (
              <>
                <Handle
                  side="start"
                  outside={isShort}
                  onPointerDown={beginDrag}
                />
                <Handle
                  side="end"
                  outside={isShort}
                  onPointerDown={beginDrag}
                />
              </>
            )}
            {drag && (
              <div className="pointer-events-none absolute top-0 left-full ml-2 rounded bg-foreground px-1 leading-6 whitespace-nowrap text-background">
                {formatSpan(shown)}
              </div>
            )}
          </div>
        )}
        {shown && !drag && (isBefore || isAfter) && (
          <button
            type="button"
            aria-label={`Go to ${name}, ${formatDay(shown.start)}`}
            title={formatSpan(shown)}
            className="absolute inset-y-1 flex w-7 cursor-pointer items-center justify-center rounded-md border bg-background text-muted-foreground hover:bg-accent"
            style={{
              left: isBefore
                ? viewport.left + 4
                : viewport.left + viewport.width - 32,
            }}
            onClick={() => timeline.showDay(shown.start)}
          >
            {isBefore ? (
              <ArrowLeft className="size-4" />
            ) : (
              <ArrowRight className="size-4" />
            )}
          </button>
        )}
      </div>
    </div>
  );
};

const Handle = ({
  side,
  outside,
  onPointerDown,
}: {
  side: 'start' | 'end';
  outside: boolean;
  onPointerDown: (event: React.PointerEvent, edge: TimelineEdge) => void;
}) => (
  <div
    data-testid={`timeline-${side}`}
    className={cn(
      'absolute inset-y-0 w-1.5 cursor-ew-resize rounded bg-foreground/30 opacity-0 group-hover/timeline-bar:opacity-100',
      side === 'start'
        ? outside
          ? '-left-1.5'
          : 'left-0'
        : outside
          ? '-right-1.5'
          : 'right-0'
    )}
    onPointerDown={(event) => onPointerDown(event, side)}
  />
);
