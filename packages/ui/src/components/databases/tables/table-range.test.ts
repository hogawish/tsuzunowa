import { expect, it } from 'vitest';

import { tableRange } from './table-range';

it('keeps the same window when thousands of rows are appended', () => {
  const range = { startIndex: 200, endIndex: 220, overscan: 10, count: 300 };
  const visible = tableRange(range, []);
  expect(visible).toHaveLength(41);
  expect(tableRange({ ...range, count: 5000 }, [])).toEqual(visible);
});

it('keeps the focused cell, its Enter target and drag source in DOM order', () => {
  const range = { startIndex: 300, endIndex: 302, overscan: 1, count: 5000 };
  expect(tableRange(range, [0, 4999, 301, -1])).toEqual([
    0, 1, 299, 300, 301, 302, 303, 4998, 4999,
  ]);
});
