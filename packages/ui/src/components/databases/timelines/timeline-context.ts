import { createContext, useContext } from 'react';

import type { DateFieldAttributes } from '@colanode/core';
import type { TimelineDay } from '@colanode/ui/lib/timeline';

export const TIMELINE_ROW_HEIGHT = 36;

interface TimelineContext {
  startField: DateFieldAttributes;
  endField: DateFieldAttributes | undefined;
  /** The first day that is laid out, and how many follow it. */
  start: TimelineDay;
  days: number;
  pixelsPerDay: number;
  nameWidth: number;
  /** The part of the grid in sight. `left` leaves out the name column. */
  viewport: { left: number; width: number; top: number; height: number };
  /** The day under a pointer, with the part of the day that has passed. */
  getDayAt: (clientX: number) => number;
  /** Scrolls on when a drag that began at `from` reaches the edge ahead. */
  scrollNearEdge: (clientX: number, from: number) => void;
  showDay: (day: TimelineDay) => void;
}

export const TimelineContext = createContext<TimelineContext>(
  {} as TimelineContext
);

export const useTimeline = () => useContext(TimelineContext);
