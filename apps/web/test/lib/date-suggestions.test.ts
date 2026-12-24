import { describe, expect, it } from 'vitest';

import { findDateSuggestions } from '@colanode/ui/lib/date-suggestions';

// A Thursday, late enough that the UTC day differs in part of the world.
const now = new Date(2026, 11, 24, 21, 5, 30);
const day = (year: number, month: number, date: number) =>
  new Date(year, month - 1, date).toLocaleDateString();
const first = (query: string, at = now) =>
  findDateSuggestions(query, at)[0]?.getText(at);

describe('date suggestions', () => {
  it('offers the everyday ones before anything is typed', () => {
    expect(findDateSuggestions('', now).map(({ name }) => name)).toEqual([
      'Today',
      'Tomorrow',
      'Yesterday',
      'Now',
    ]);
  });

  it.each([
    ['today', day(2026, 12, 24)],
    ['TODAY', day(2026, 12, 24)],
    ['今日', day(2026, 12, 24)],
    ['きょう', day(2026, 12, 24)],
    ['tomorrow', day(2026, 12, 25)],
    ['明日', day(2026, 12, 25)],
    ['明後日', day(2026, 12, 26)],
    ['yesterday', day(2026, 12, 23)],
    ['昨日', day(2026, 12, 23)],
    ['一昨日', day(2026, 12, 22)],
    ['来週', day(2026, 12, 31)],
    ['来月', day(2027, 1, 24)],
    ['月初', day(2026, 12, 1)],
    ['月末', day(2026, 12, 31)],
    ['monday', day(2026, 12, 28)],
    ['金曜', day(2026, 12, 25)],
    // A weekday is always a day to come, never today.
    ['木曜日', day(2026, 12, 31)],
  ])('%s is one calendar day', (query, expected) => {
    expect(first(query)).toBe(expected);
  });

  it('writes the time the way the app writes times', () => {
    const time = now.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
    expect(first('now')).toBe(`${day(2026, 12, 24)} ${time}`);
    expect(first('今')).toBe(`${day(2026, 12, 24)} ${time}`);
    expect(first('time')).toBe(time);
    expect(first('時刻')).toBe(time);
  });

  it.each([
    ['+3', day(2026, 12, 27)],
    ['-3', day(2026, 12, 21)],
    ['+2w', day(2027, 1, 7)],
    ['+1m', day(2027, 1, 24)],
    ['3日後', day(2026, 12, 27)],
    ['3日前', day(2026, 12, 21)],
    ['2週間後', day(2027, 1, 7)],
    ['1か月後', day(2027, 1, 24)],
    ['1ヶ月前', day(2026, 11, 24)],
  ])('%s counts from today', (query, expected) => {
    expect(first(query)).toBe(expected);
  });

  it('stays inside a shorter month', () => {
    expect(first('+1m', new Date(2027, 0, 31))).toBe(day(2027, 2, 28));
  });

  it.each([
    ['1/13', day(2026, 1, 13)],
    ['1月13日', day(2026, 1, 13)],
    ['2027-01-13', day(2027, 1, 13)],
    ['2027/1/13', day(2027, 1, 13)],
    ['2027年1月13日', day(2027, 1, 13)],
  ])('%s is a written date', (query, expected) => {
    expect(first(query)).toBe(expected);
    expect(findDateSuggestions(query, now)).toHaveLength(1);
  });

  it.each(['2/30', '13/1', '2027-02-29', 'alice', '今日までに', '+', '3'])(
    '%s is not a date',
    (query) => {
      expect(findDateSuggestions(query, now)).toEqual([]);
    }
  );
});
