import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FieldAttributes } from '@colanode/core';
import { getShownDateFilter } from '@colanode/ui/lib/databases';

import {
  mountDatabase,
  testRecord,
  testView,
  unmountDatabase,
} from '../helpers/database';

vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));

beforeEach(() => {
  // 40 pixels are one day in the timeline below, and 300 go to the names.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1100);
});
afterEach(async () => {
  await unmountDatabase();
  vi.restoreAllMocks();
});

const due: FieldAttributes = {
  id: 'due',
  type: 'date',
  name: 'Due',
  index: 'a0',
};
const made: FieldAttributes = {
  id: 'made',
  type: 'created_at',
  name: 'Made',
  index: 'a1',
};
const calendar = testView({ layout: 'calendar', groupBy: 'due' });
const timeline = testView({ timeline: { startFieldId: 'due', scale: 'day' } });
const now = new Date();
const day = (months: number, date: number) =>
  new Date(
    Date.UTC(now.getFullYear(), now.getMonth() + months, date)
  ).toISOString();
const today = day(0, now.getDate());

const show = async (view: ReturnType<typeof testView>) => {
  const { nodes } = await mountDatabase({
    fields: [due, made],
    records: [testRecord('a', 'Shot 1')],
    views: [view],
  });
  const known = new Set(nodes.keys());
  return async (button = 'New') => {
    fireEvent.click(await screen.findByRole('button', { name: button }));
    let id: string | undefined;
    await waitFor(() => {
      id = [...nodes.keys()].find((key) => !known.has(key)) as string;
      expect(id).toBeDefined();
    });
    known.add(id!);
    const { fields } = nodes.get(id!) as unknown as {
      fields: Record<string, { value: string }>;
    };
    return fields.due?.value;
  };
};

describe('a record added above a calendar', () => {
  it('is due today, or on the first of another month on show', async () => {
    const add = await show(calendar);
    expect(await add()).toBe(today);
    fireEvent.click(screen.getByRole('button', { name: /next month/i }));
    expect(await add()).toBe(day(1, 1));
    fireEvent.click(screen.getByRole('button', { name: /previous month/i }));
    fireEvent.click(screen.getByRole('button', { name: /previous month/i }));
    expect(await add()).toBe(day(-1, 1));
  });

  it('gets no date when the calendar goes by when a record was made', async () => {
    const add = await show(testView({ layout: 'calendar', groupBy: 'made' }));
    expect(await add()).toBeUndefined();
  });

  it('takes the day on show over a date the view filters by', async () => {
    const add = await show(
      testView({
        layout: 'calendar',
        groupBy: 'due',
        filters: {
          f: {
            id: 'f',
            type: 'field',
            fieldId: 'due',
            operator: 'is_on_or_after',
            value: day(-6, 1),
          },
        },
      })
    );
    expect(await add()).toBe(today);
  });
});

it.each(['New', 'Add record'])(
  'puts a record added to a timeline with "%s" in the days on show',
  async (button) => {
    const add = await show(timeline);
    expect(await add(button)).toBe(today);
    for (let times = 0; times < 4; times++)
      fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    const value = await add(button);
    expect(Date.parse(value!)).toBeGreaterThan(Date.parse(today));
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    expect(await add(button)).toBe(today);
  }
);

it('gives a record in a table no date', async () => {
  const add = await show(testView());
  expect(await add()).toBeUndefined();
});

it('chooses today while it is one of the days on show', () => {
  const at = (date: number) => new Date(day(0, date));
  const choose = (date: number) => {
    const filter = getShownDateFilter('due', at(date), at(5), at(9));
    return filter.type === 'field' && filter.value;
  };
  expect(choose(5)).toBe(day(0, 5));
  expect(choose(9)).toBe(day(0, 9));
  expect(choose(4)).toBe(day(0, 5));
  expect(choose(10)).toBe(day(0, 5));
});
