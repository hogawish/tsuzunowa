import type { DatabaseTimelineScale, FieldValue } from '@colanode/core';

const DAY = 86_400_000;

/** A whole day, counted from 1970-01-01. Date fields hold a day in UTC. */
export type TimelineDay = number;
export type TimelineSpan = { start: TimelineDay; end: TimelineDay };
export type TimelineEdge = 'move' | 'start' | 'end';
export type TimelineFields = {
  startFieldId: string;
  endFieldId?: string | null;
};

export const TIMELINE_SCALES: Record<
  DatabaseTimelineScale,
  { label: string; pixelsPerDay: number; days: number }
> = {
  // `days` is how much of the calendar is laid out at once. The grid moves
  // that stretch along as the reader scrolls, so it is not a limit.
  day: { label: 'Day', pixelsPerDay: 40, days: 180 },
  week: { label: 'Week', pixelsPerDay: 16, days: 448 },
  month: { label: 'Month', pixelsPerDay: 5, days: 1460 },
};

const readDay = (value: FieldValue | undefined): TimelineDay | null => {
  if (value?.type !== 'string') return null;
  const time = Date.parse(value.value);
  return Number.isNaN(time) ? null : Math.floor(time / DAY);
};

/** Today where the reader is, on the same scale as a date field. */
export const getToday = (now = new Date()): TimelineDay =>
  Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / DAY;

export const toDate = (day: TimelineDay) => new Date(day * DAY);

export const formatDay = (day: TimelineDay) =>
  toDate(day).toLocaleDateString(undefined, { timeZone: 'UTC' });

export const formatSpan = ({ start, end }: TimelineSpan) =>
  start === end ? formatDay(start) : `${formatDay(start)} – ${formatDay(end)}`;

export const getTimelineSpan = (
  fields: Record<string, FieldValue>,
  { startFieldId, endFieldId }: TimelineFields
): TimelineSpan | null => {
  const start = readDay(fields[startFieldId]);
  if (start === null) return null;
  const end = endFieldId ? readDay(fields[endFieldId]) : null;
  // An end before the start is a mistake in the data. The bar stays where
  // the start says instead of disappearing.
  return { start, end: Math.max(start, end ?? start) };
};

export const dragTimelineSpan = (
  { start, end }: TimelineSpan,
  edge: TimelineEdge,
  days: number
): TimelineSpan => {
  if (edge === 'move') return { start: start + days, end: end + days };
  if (edge === 'start') return { start: Math.min(start + days, end), end };
  return { start, end: Math.max(end + days, start) };
};

// Keeps how the value was written: a plain day stays a plain day, and an
// imported time of day is carried along.
const shiftValue = (value: string, days: number) => {
  const moved = new Date(Date.parse(value) + days * DAY).toISOString();
  return value.length === 10 ? moved.slice(0, 10) : moved;
};

/**
 * The field values a finished drag writes, or null when it changes nothing.
 * It works from the record as it is now, not as it was when the drag began,
 * so somebody else's edit in between is moved rather than undone.
 */
export const moveTimelineFields = (
  fields: Record<string, FieldValue>,
  timeline: TimelineFields,
  edge: TimelineEdge,
  days: number
): Record<string, FieldValue> | null => {
  const { startFieldId, endFieldId } = timeline;
  const span = getTimelineSpan(fields, timeline);
  const startValue = fields[startFieldId];
  if (!span || startValue?.type !== 'string') return null;
  // Without a second field there is nowhere to keep a length.
  if (edge !== 'move' && !endFieldId) return null;
  const next = dragTimelineSpan(span, edge, days);
  if (next.start === span.start && next.end === span.end) return null;

  const changes: Record<string, FieldValue> = {};
  if (next.start !== span.start)
    changes[startFieldId] = {
      type: 'string',
      value: shiftValue(startValue.value, next.start - span.start),
    };
  if (!endFieldId) return changes;
  const endValue = fields[endFieldId];
  const endDay = readDay(endValue);
  if (endDay === null || endValue?.type !== 'string') {
    // Moving a one-day bar leaves its blank end blank. Stretching it by
    // either side is what gives it one.
    if (edge !== 'move')
      changes[endFieldId] = {
        type: 'string',
        value: shiftValue(startValue.value, next.end - span.start),
      };
  } else {
    const by = edge === 'move' ? days : next.end - endDay;
    if (by !== 0 && edge !== 'start')
      changes[endFieldId] = {
        type: 'string',
        value: shiftValue(endValue.value, by),
      };
  }
  return changes;
};

export type TimelineTick = { day: TimelineDay; days: number; label: string };

const label = (day: TimelineDay, options: Intl.DateTimeFormatOptions) =>
  toDate(day).toLocaleDateString(undefined, { timeZone: 'UTC', ...options });

const startOfMonth = (day: TimelineDay, months = 0) => {
  const date = toDate(day);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1) / DAY;
};
const startOfYear = (day: TimelineDay, years = 0) =>
  Date.UTC(toDate(day).getUTCFullYear() + years, 0, 1) / DAY;
// 1970-01-01 was a Thursday, and a week begins on Monday.
const startOfWeek = (day: TimelineDay) => day - ((((day + 3) % 7) + 7) % 7);

export const isWeekend = (day: TimelineDay) => day - startOfWeek(day) >= 5;

const ticks = (
  start: TimelineDay,
  end: TimelineDay,
  first: (day: TimelineDay) => TimelineDay,
  next: (day: TimelineDay) => TimelineDay,
  options: Intl.DateTimeFormatOptions
) => {
  const result: TimelineTick[] = [];
  for (let day = first(start); day < end; day = next(day)) {
    // The first one may begin before the stretch that is laid out.
    const from = Math.max(day, start);
    result.push({
      day: from,
      days: Math.min(next(day), end) - from,
      label: label(day, options),
    });
  }
  return result;
};

/** The two header rows for the days from `start` up to but not `end`. */
export const getTimelineTicks = (
  scale: DatabaseTimelineScale,
  start: TimelineDay,
  end: TimelineDay
): { major: TimelineTick[]; minor: TimelineTick[] } => {
  const months = (options: Intl.DateTimeFormatOptions) =>
    ticks(start, end, startOfMonth, (day) => startOfMonth(day, 1), options);
  if (scale === 'month')
    return {
      major: ticks(start, end, startOfYear, (day) => startOfYear(day, 1), {
        year: 'numeric',
      }),
      minor: months({ month: 'short' }),
    };
  return {
    major: months({ year: 'numeric', month: 'long' }),
    minor:
      scale === 'week'
        ? ticks(start, end, startOfWeek, (day) => day + 7, {
            month: 'numeric',
            day: 'numeric',
          })
        : ticks(
            start,
            end,
            (day) => day,
            (day) => day + 1,
            { day: 'numeric' }
          ),
  };
};
