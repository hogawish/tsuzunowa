import { expect, it } from 'vitest';

import {
  changeIn,
  placeInText,
  readLine,
  sameOffset,
  textOffset,
} from '@colanode/ui/lib/line-on-screen';

const line = (html: string) => {
  const element = document.createElement('p');
  element.innerHTML = html;
  return element;
};

it('finds the same place in a text that was changed here and there', () => {
  const text = '漢字の行です';
  const shown = '漢字かなの行かなです';
  // Before and after each letter that both have.
  expect(sameOffset(shown, text, 0)).toBe(0);
  expect(sameOffset(shown, text, 2)).toBe(2);
  expect(sameOffset(shown, text, 5)).toBe(3);
  expect(sameOffset(shown, text, 10)).toBe(6);
  expect(sameOffset(text, shown, 3)).toBe(5);
  expect(sameOffset(text, shown, 6)).toBe(10);
  // Inside of what was changed: after it.
  expect(sameOffset('the COLOUR of', 'the color of', 7)).toBe(9);
});

it('counts letters on the screen as the document does', () => {
  const p = line(
    'a<font><b>bc</b></font><span contenteditable="false">page</span>d<br class="ProseMirror-trailingBreak">'
  );
  expect(readLine(p)).toBe('abc\uFFFCd');
  const bc = p.querySelector('b')!.firstChild!;
  expect(textOffset(p, bc, 1)).toBe(2);
  expect(textOffset(p, p, 3)).toBe(4);
  expect(placeInText(p, 2)).toEqual({ node: bc, offset: 1 });
  expect(placeInText(p, 4)).toEqual({ node: p.childNodes[3], offset: 0 });
});

it('puts the end of a line outside of what a tool added to a word', () => {
  const p = line('a<ruby>漢<rt>かん</rt></ruby>');
  expect(placeInText(p, readLine(p).length)).toEqual({ node: p, offset: 2 });
  expect(placeInText(line(''), 0).offset).toBe(0);
});

it('finds the one part that was replaced', () => {
  expect(changeIn('plain line', 'fixed line')).toEqual({
    from: 0,
    to: 5,
    text: 'fixed',
  });
  expect(changeIn('aa', 'aaa')).toEqual({ from: 2, to: 2, text: 'a' });
});
