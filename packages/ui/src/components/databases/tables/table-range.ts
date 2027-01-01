import { defaultRangeExtractor, type Range } from '@tanstack/react-virtual';
export function tableRange(range: Range, pinned: number[]) {
  const indexes = new Set(defaultRangeExtractor(range));
  for (const index of pinned) {
    if (index < 0) continue;
    // Enter moves to the adjacent DOM sibling even after scrolling away.
    for (const i of [index - 1, index, index + 1])
      if (i >= 0 && i < range.count) indexes.add(i);
  }
  return [...indexes].sort((a, b) => a - b);
}
