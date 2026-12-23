import { expect, it } from 'vitest';

import {
  databaseViewAttributesSchema,
  getDatabaseViewLayout,
  type FieldValue,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import {
  dragTimelineSpan,
  getTimelineSpan,
  getTimelineTicks,
  getToday,
  isWeekend,
  moveTimelineFields,
} from '@colanode/ui/lib/timeline';

const day = (text: string) => Date.parse(text) / 86_400_000;
const text = (value: string): FieldValue => ({ type: 'string', value });
const both = { startFieldId: 's', endFieldId: 'e' };

const stored = {
  type: 'database_view' as const,
  parentId: 'db',
  name: 'Plan',
  layout: 'table' as const,
  index: 'a0',
};

it('stores a timeline on a table, so older code still finds a table', () => {
  const view = {
    ...stored,
    timeline: { startFieldId: 's', endFieldId: 'e', scale: 'week' as const },
  };
  expect(databaseViewAttributesSchema.parse(view)).toEqual(view);
  expect(getDatabaseViewLayout(view)).toBe('timeline');
  expect(getDatabaseViewLayout(stored)).toBe('table');
  expect(getDatabaseViewLayout({ ...view, layout: 'board' })).toBe('board');
});

it('survives an edit made by code that does not know timelines', () => {
  const older = databaseViewAttributesSchema.omit({ timeline: true });
  const document = new YDoc();
  const view = { ...stored, timeline: { startFieldId: 's' } };
  document.update(databaseViewAttributesSchema, view);
  document.update(older, { ...document.getObject<typeof view>(), name: 'New' });
  expect(document.getObject()).toEqual({ ...view, name: 'New' });
  // And it can be edited here again afterwards.
  document.update(databaseViewAttributesSchema, {
    ...view,
    timeline: { startFieldId: 's', endFieldId: 'e' },
  });
  expect(document.getObject()).toMatchObject({
    timeline: { startFieldId: 's', endFieldId: 'e' },
  });
});

it('reads a bar from its two dates', () => {
  expect(
    getTimelineSpan(
      { s: text('2026-03-02'), e: text('2026-03-05T00:00:00.000Z') },
      both
    )
  ).toEqual({ start: day('2026-03-02'), end: day('2026-03-05') });
  const oneDay = { start: day('2026-03-02'), end: day('2026-03-02') };
  expect(getTimelineSpan({ s: text('2026-03-02') }, both)).toEqual(oneDay);
  // An end before the start leaves the bar where the start says.
  expect(
    getTimelineSpan({ s: text('2026-03-02'), e: text('2026-02-01') }, both)
  ).toEqual(oneDay);
  expect(getTimelineSpan({ e: text('2026-03-02') }, both)).toBeNull();
  expect(getTimelineSpan({ s: text('soon') }, both)).toBeNull();
});

it('moves both dates and keeps how each was written', () => {
  const fields = {
    s: text('2026-02-27'),
    e: text('2026-03-01T06:30:00.000Z'),
  };
  expect(moveTimelineFields(fields, both, 'move', 2)).toEqual({
    s: text('2026-03-01'),
    e: text('2026-03-03T06:30:00.000Z'),
  });
  expect(moveTimelineFields(fields, both, 'move', 0)).toBeNull();
});

it('changes only the side that was pulled, and never past the other', () => {
  const fields = { s: text('2026-03-02'), e: text('2026-03-05') };
  expect(moveTimelineFields(fields, both, 'start', -1)).toEqual({
    s: text('2026-03-01'),
  });
  expect(moveTimelineFields(fields, both, 'end', 3)).toEqual({
    e: text('2026-03-08'),
  });
  expect(moveTimelineFields(fields, both, 'start', 99)).toEqual({
    s: text('2026-03-05'),
  });
  expect(moveTimelineFields(fields, both, 'end', -99)).toEqual({
    e: text('2026-03-02'),
  });
});

it('gives a one-day bar an end only when it is stretched', () => {
  const fields = { s: text('2026-03-02') };
  expect(moveTimelineFields(fields, both, 'move', 1)).toEqual({
    s: text('2026-03-03'),
  });
  expect(moveTimelineFields(fields, both, 'end', 2)).toEqual({
    e: text('2026-03-04'),
  });
  expect(moveTimelineFields(fields, both, 'start', -2)).toEqual({
    s: text('2026-02-28'),
    e: text('2026-03-02'),
  });
  // With no end field there is nowhere to keep a length.
  expect(
    moveTimelineFields(fields, { startFieldId: 's' }, 'end', 2)
  ).toBeNull();
});

it('shows the same bar while dragging as the one it saves', () => {
  const fields = { s: text('2026-03-02'), e: text('2026-03-05') };
  for (const edge of ['move', 'start', 'end'] as const)
    for (const days of [-9, -1, 1, 9])
      expect(
        getTimelineSpan(
          { ...fields, ...moveTimelineFields(fields, both, edge, days) },
          both
        )
      ).toEqual(dragTimelineSpan(getTimelineSpan(fields, both)!, edge, days));
});

it.each(['day', 'week', 'month'] as const)(
  'covers every day of the %s header once',
  (scale) => {
    const start = day('2025-12-17');
    const end = day('2027-02-03');
    const ticks = getTimelineTicks(scale, start, end);
    for (const row of [ticks.major, ticks.minor]) {
      let next = start;
      for (const tick of row) {
        expect(tick.day).toBe(next);
        next += tick.days;
      }
      expect(next).toBe(end);
    }
  }
);

it('moves UTC days across DST transitions without shortening the range', () => {
  for (const [first, last] of [
    ['2026-03-07', '2026-03-08'],
    ['2026-10-31', '2026-11-01'],
  ] as const) {
    const values = { s: text(first), e: text(last) };
    const moved = moveTimelineFields(values, both, 'move', 1)!;
    expect(moved.s).toEqual(text(last));
    expect(getTimelineSpan(moved, both)).toEqual({
      start: day(last),
      end: day(last) + 1,
    });
  }
});

it('knows weekends and the local day', () => {
  expect(isWeekend(day('2026-03-06'))).toBe(false);
  expect(isWeekend(day('2026-03-07'))).toBe(true);
  expect(isWeekend(day('2026-03-08'))).toBe(true);
  expect(isWeekend(day('1969-12-28'))).toBe(true);
  expect(getToday(new Date(2026, 2, 7, 23, 59))).toBe(day('2026-03-07'));
});
