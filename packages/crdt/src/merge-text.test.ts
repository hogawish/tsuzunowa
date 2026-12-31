import { describe, expect, it } from 'vitest';

import { changeSamePlace, mergeText, movePosition } from './merge-text';

describe('a text two people edit at once', () => {
  it.each([
    ['one', 'one two', 'zero one', 'zero one two'],
    ['', 'same', 'same', 'same'],
    ['hello', 'hallo', 'hello you', 'hallo you'],
    ['one two', 'one', 'one', 'one'],
    ['日本語', '日本語です', 'この日本語', 'この日本語です'],
    ['😀', '😀😁', '😂😀', '😂😀😁'],
    ['ab', 'a', 'b', ''],
    ['one two three', 'one three', 'one', 'one'],
    ['a', 'x a b', 'a b', 'x a b'],
  ])('keeps what both did: %j to %j and %j', (before, theirs, mine, both) => {
    expect(mergeText(theirs, before, mine)).toBe(both);
    expect(mergeText(mine, before, theirs)).toBe(both);
  });

  it.each([
    [
      'another text, and the next word of the old one',
      '自分が',
      '相手が書いた',
      '自分が書いた',
    ],
    ['both replace all of it', 'はじめ', '自分が', '相手が書いた'],
    ['both write into an empty one', '', 'theirs', 'mine'],
    ['both add at the end', 'note', 'note A', 'note B'],
    [
      'a word replaced, and added to',
      '見積もり確認',
      '見積もり提出',
      '見積もり確認済み',
    ],
    ['two words side by side', '東京大阪', '京都大阪', '東京神戸'],
    ['one empties it, one adds', 'hello', '', 'hello you'],
    ['a change elsewhere too', 'one two', 'zero one 2', 'one three'],
  ])('is one of the two: %s', (_name, before, one, other) => {
    expect(mergeText(one, before, other)).toBe(other);
    expect(mergeText(other, before, one)).toBe(one);
  });

  it('takes little time where nothing is alike', () => {
    const [a, b] = ['あい', 'うえ'].map((part) => part.repeat(20_000));
    const start = performance.now();
    expect(mergeText(`x${a}`, a!, b!)).toBe(b);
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

it.each([
  ['hello', 'hello A', 'X hello', false],
  ['hello', 'hello A', 'hello B', true],
  ['hello you', 'hello', 'other', true],
  ['hello', 'hello', 'other', false],
])('whether from %j to %j and %j changes one place: %j', (from, a, b, same) => {
  expect(changeSamePlace(from, a, b)).toBe(same);
});
