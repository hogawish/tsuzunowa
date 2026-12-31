import { describe, expect, it } from 'vitest';

import { mergeText, movePosition } from './merge-text';

describe('a text two people edit at once', () => {
  it.each([
    ['one', 'one two', 'zero one', 'zero one two'],
    ['', 'same', 'same', 'same'],
    ['', 'a', 'b', 'ab'],
    ['hello', '', 'hello you', ' you'],
    ['note', 'theirs', 'mine', 'theirsmine'],
    ['hello', 'hallo', 'hello you', 'hallo you'],
    ['one two', 'one', 'one', 'one'],
    ['日本語', '日本語です', 'この日本語', 'この日本語です'],
    ['😀', '😀😁', '😂😀', '😂😀😁'],
  ])('from %j to %j and %j', (before, theirs, mine, both) => {
    expect(mergeText(theirs, before, mine)).toBe(both);
  });

  it('takes little time where nothing is alike', () => {
    const [a, b] = ['あい', 'うえ'].map((part) => part.repeat(20_000));
    const start = performance.now();
    expect(mergeText(`x${a}`, a!, b!)).toBe(`x${b}`);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

it.each([
  ['hello', 'AA hello', 2, 5],
  ['hello', 'hello BB', 2, 2],
  ['hello', 'hello BB', 5, 5],
  ['hello world', 'world', 3, 0],
  ['hello world', 'world', 8, 2],
  ['', 'theirs', 0, 0],
])('from %j to %j the cursor goes from %i to %i', (before, after, from, to) => {
  expect(movePosition(before, after, from)).toBe(to);
});
