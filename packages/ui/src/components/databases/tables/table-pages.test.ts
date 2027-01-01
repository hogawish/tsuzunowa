import { expect, it } from 'vitest';

import { pageDelta, tableSlots } from './table-pages';

it('reads only the added slots across 5000 rows', () => {
  const ids = Array.from({ length: 5000 }, (_, i) => String(i));
  const slots = tableSlots(ids, []);
  const read: string[] = [];
  for (let i = 0; i < 5000; i += 50) {
    const delta = pageDelta(slots, i, i + 50);
    expect(delta.length).toBe(50);
    read.push(...delta);
  }
  expect(read).toEqual(ids);
});

it('keeps saved slots and rebuilds the full order when a row crosses a boundary', () => {
  const saved = ['d', 'filtered', 'a'];
  expect(tableSlots(['a', 'b', 'c', 'd'], saved)).toEqual([
    'd',
    undefined,
    'a',
    'b',
    'c',
  ]);
  const changed = tableSlots(['c', 'd', 'a', 'b'], saved);
  expect([...pageDelta(changed, 0, 4), ...pageDelta(changed, 4, 5)]).toEqual([
    'd',
    'a',
    'c',
    'b',
  ]);
});
