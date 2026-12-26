import { ChevronLeft, ChevronRight } from 'lucide-react';
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import type {
  DatabaseTimelineScale,
  DatabaseViewFilterAttributes,
  DateFieldAttributes,
} from '@colanode/core';
import { TimelineContext } from '@colanode/ui/components/databases/timelines/timeline-context';
import { TimelineGroups } from '@colanode/ui/components/databases/timelines/timeline-groups';
import { TimelineSection } from '@colanode/ui/components/databases/timelines/timeline-section';
import { Button } from '@colanode/ui/components/ui/button';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { boardGroupFields } from '@colanode/ui/lib/board-drag';
import {
  getTimelineTicks,
  getToday,
  isWeekend,
  TIMELINE_SCALES,
  type TimelineDay,
  type TimelineTick,
} from '@colanode/ui/lib/timeline';
import { cn } from '@colanode/ui/lib/utils';

// How close to the end of the laid-out days a reader may scroll before the
// stretch is moved along.
const SCROLL_MARGIN = 800;
const EDGE = 32;

interface TimelineGridProps {
  startField: DateFieldAttributes;
  endField: DateFieldAttributes | undefined;
  initialScale: DatabaseTimelineScale;
  actions: ReactNode;
  /** Told which days are in sight, the first and the last of them. */
  shownDays: RefObject<{ first: TimelineDay; last: TimelineDay } | null>;
}

export const TimelineGrid = ({
  startField,
  endField,
  initialScale,
  actions,
  shownDays,
}: TimelineGridProps) => {
  const database = useDatabase();
  const view = useDatabaseView();
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const today = getToday();

  // The stretch of days that is laid out, and the day to bring to `offset`
  // pixels from the left of it once it is.
  const place = (
    scale: DatabaseTimelineScale,
    day: number,
    offset: number
  ) => ({
    scale,
    start: Math.floor(day) - TIMELINE_SCALES[scale].days / 2,
    day,
    offset,
  });
  const [laidOut, setLaidOut] = useState(() => place(initialScale, today, 0));
  const { scale, start } = laidOut;
  const { pixelsPerDay, days } = TIMELINE_SCALES[scale];
  const end = start + days;
  const width = days * pixelsPerDay;

  const [box, setBox] = useState({ left: 0, width: 0, top: 0, height: 0 });
  // The names must not cover the whole of a narrow screen.
  const nameWidth = Math.round(
    Math.min(Math.max(view.nameWidth, 120), 320, (box.width || 960) * 0.4)
  );

  const measure = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    const next = {
      left: element.scrollLeft,
      width: element.clientWidth,
      top: element.scrollTop,
      height: element.clientHeight,
    };
    setBox((current) =>
      current.left === next.left &&
      current.width === next.width &&
      current.top === next.top &&
      current.height === next.height
        ? current
        : next
    );
  }, []);

  const measuredWidth = scroller.current?.clientWidth ?? 0;
  const third = Math.max(0, (measuredWidth - nameWidth) / 3);
  const showDay = (day: TimelineDay, nextScale = scale) =>
    setLaidOut(place(nextScale, day, third));

  const opened = useRef(false);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    // The first time there was no width yet to work the offset out from.
    const offset = opened.current
      ? laidOut.offset
      : Math.max(0, (element.clientWidth - nameWidth) / 3);
    opened.current = true;
    element.scrollLeft =
      (laidOut.day - laidOut.start) *
        TIMELINE_SCALES[laidOut.scale].pixelsPerDay -
      offset;
    measure();
  }, [laidOut, measure]);

  useEffect(() => {
    if (!scroller.current || !content.current) return;
    // Rows arriving above a section move it without anybody scrolling.
    const observer = new ResizeObserver(measure);
    observer.observe(scroller.current);
    observer.observe(content.current);
    return () => observer.disconnect();
  }, [measure]);

  const handleScroll = () => {
    measure();
    const element = scroller.current;
    if (!element || element.clientWidth === 0) return;
    const { scrollLeft } = element;
    const last = width + nameWidth - element.clientWidth;
    if (last < SCROLL_MARGIN * 3) return;
    if (scrollLeft < SCROLL_MARGIN || scrollLeft > last - SCROLL_MARGIN)
      setLaidOut(place(scale, start + scrollLeft / pixelsPerDay, 0));
  };

  const getDayAt = (clientX: number) => {
    const element = scroller.current;
    if (!element) return start;
    const x = clientX - element.getBoundingClientRect().left - nameWidth;
    return start + (element.scrollLeft + x) / pixelsPerDay;
  };
  // A drag keeps its handlers for as long as it lasts, while the days under
  // it may be moved along.
  const latest = useRef({ getDayAt });
  latest.current = { getDayAt };

  const viewport = {
    ...box,
    width: Math.max(0, box.width - nameWidth),
  };
  const context = {
    startField,
    endField,
    start,
    days,
    pixelsPerDay,
    nameWidth,
    viewport,
    getDayAt: (clientX: number) => latest.current.getDayAt(clientX),
    scrollNearEdge: (clientX: number, from: number) => {
      const element = scroller.current;
      if (!element) return;
      const { left, right } = element.getBoundingClientRect();
      if (clientX > from && clientX > right - EDGE)
        element.scrollLeft += EDGE / 2;
      else if (clientX < from && clientX < left + nameWidth + EDGE)
        element.scrollLeft -= EDGE / 2;
    },
    showDay: (day: TimelineDay) => showDay(day),
  };

  const ticks = useMemo(
    () => getTimelineTicks(scale, start, end),
    [scale, start, end]
  );
  const weekends = useMemo(
    () =>
      scale === 'month'
        ? []
        : Array.from({ length: days }, (_, index) => start + index).filter(
            isWeekend
          ),
    [scale, start, days]
  );

  const filters = useMemo(
    (): DatabaseViewFilterAttributes[] => [
      ...view.filters,
      {
        id: 'timeline_dated',
        type: 'field',
        fieldId: startField.id,
        operator: 'is_not_empty',
      },
    ],
    [view.filters, startField.id]
  );
  const groupField = database.fields.find(
    ({ id, type }) => id === view.groupBy && boardGroupFields.includes(type)
  );

  const firstDay = start + box.left / pixelsPerDay;
  useEffect(() => {
    // Whole days only: a bar on a day that is cut off is easily missed.
    const first = Math.ceil(firstDay);
    const last = Math.floor(firstDay + viewport.width / pixelsPerDay) - 1;
    shownDays.current = { first, last: Math.max(first, last) };
  });
  const page = Math.max(1, Math.floor(viewport.width / pixelsPerDay / 2));
  const move = (by: number) =>
    setLaidOut(place(scale, Math.round(firstDay) + by, 0));

  // A long month or year keeps its label in sight beside the names.
  const row = (items: TimelineTick[], className: string, follow = false) => (
    <div className="relative h-6">
      {items.map((tick) => (
        <div
          key={tick.day}
          className={cn(
            'absolute inset-y-0 border-l text-xs leading-6 whitespace-nowrap',
            !follow && 'overflow-hidden'
          )}
          style={{
            left: (tick.day - start) * pixelsPerDay,
            width: tick.days * pixelsPerDay,
          }}
        >
          <span
            className={cn(
              'inline-block max-w-full truncate px-1',
              follow && 'sticky',
              className
            )}
            style={follow ? { left: nameWidth } : undefined}
          >
            {tick.label}
          </span>
        </div>
      ))}
    </div>
  );

  return (
    <TimelineContext.Provider value={context}>
      <div className="flex flex-wrap items-center justify-between gap-2 py-1 text-sm">
        <div className="flex items-center gap-1">
          <div role="group" aria-label="Zoom" className="flex">
            {(
              Object.entries(TIMELINE_SCALES) as [
                DatabaseTimelineScale,
                (typeof TIMELINE_SCALES)[DatabaseTimelineScale],
              ][]
            ).map(([id, { label }]) => (
              <Button
                key={id}
                type="button"
                size="sm"
                variant={id === scale ? 'secondary' : 'ghost'}
                aria-pressed={id === scale}
                onClick={() =>
                  showDay(Math.round(firstDay + third / pixelsPerDay), id)
                }
              >
                {label}
              </Button>
            ))}
          </div>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Earlier"
            onClick={() => move(-page)}
          >
            <ChevronLeft className="size-4" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => showDay(today)}
          >
            Today
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Later"
            onClick={() => move(page)}
          >
            <ChevronRight className="size-4" />
          </Button>
        </div>
        <div className="flex items-center">{actions}</div>
      </div>
      <div
        ref={scroller}
        data-testid="timeline-scroller"
        className="relative max-h-[70vh] w-full overflow-auto border-y"
        onScroll={handleScroll}
      >
        <div
          ref={content}
          className="relative isolate min-h-40"
          style={{ width: width + nameWidth }}
        >
          <div className="sticky top-0 z-30 flex border-b bg-background">
            <div
              className="sticky left-0 z-10 flex shrink-0 items-end border-r bg-background px-2 pb-1 text-xs text-muted-foreground"
              style={{ width: nameWidth }}
            >
              Name
            </div>
            <div className="relative grow">
              {row(ticks.major, 'font-medium', true)}
              {row(ticks.minor, 'text-muted-foreground')}
              {today >= start && today < end && (
                <div
                  className="absolute bottom-0 size-2 -translate-x-1/2 rounded-full bg-red-500"
                  style={{ left: (today - start + 0.5) * pixelsPerDay }}
                />
              )}
            </div>
          </div>
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-0 -z-10"
            style={{ left: nameWidth, width }}
          >
            {weekends.map((day) => (
              <div
                key={day}
                className="absolute inset-y-0 bg-muted/50"
                style={{
                  left: (day - start) * pixelsPerDay,
                  width: pixelsPerDay,
                }}
              />
            ))}
            {ticks.minor.map(({ day }) => (
              <div
                key={day}
                className="absolute inset-y-0 border-l border-border/50"
                style={{ left: (day - start) * pixelsPerDay }}
              />
            ))}
            {today >= start && today < end && (
              <div
                data-testid="timeline-today"
                className="absolute inset-y-0 border-l-2 border-red-500"
                style={{ left: (today - start + 0.5) * pixelsPerDay - 1 }}
              />
            )}
          </div>
          {groupField ? (
            <TimelineGroups field={groupField} filters={filters} />
          ) : (
            <TimelineSection filters={filters} />
          )}
        </div>
      </div>
    </TimelineContext.Provider>
  );
};
