import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { useTextBox } from '@colanode/ui/hooks/use-text-box';
import { focusUnasked } from '@colanode/ui/lib/own-input';

let store: (change: (current: string) => string) => void;
let stored = '';

afterEach(() => vi.useRealTimers());

const Box = () => {
  const [value, setValue] = useState('hello');
  stored = value;
  store = setValue;
  return <textarea {...useTextBox({ value, onEdit: setValue })} />;
};

const open = () => {
  render(<Box />);
  const box = screen.getByRole<HTMLTextAreaElement>('textbox');
  act(() => box.focus());
  return box;
};
const type = (box: HTMLTextAreaElement, value: string) =>
  fireEvent.change(box, { target: { value } });
const place = (box: HTMLTextAreaElement, at: number) => {
  box.setSelectionRange(at, at);
  fireEvent.select(box);
};

it('keeps the cursor beside the same letters', () => {
  const box = open();
  place(box, 3);
  act(() => store((text) => `theirs ${text} theirs`));
  expect(box).toHaveValue('theirs hello theirs');
  expect(box.selectionStart).toBe(10);
  expect(box.selectionEnd).toBe(10);
});

it('holds back what others type while text is being converted', () => {
  const box = open();
  place(box, 5);
  fireEvent.compositionStart(box);
  type(box, 'helloに');
  act(() => store((text) => `theirs ${text}`));
  expect(box).toHaveValue('helloに');
  expect(stored).toBe('theirs hello');
  type(box, 'helloにほん');
  type(box, 'hello日本');
  fireEvent.compositionEnd(box);
  expect(box).toHaveValue('theirs hello日本');
  expect(stored).toBe('theirs hello日本');
  expect(box.selectionStart).toBe('theirs hello日本'.length);
});

it('keeps text that is still being converted when the box goes away', () => {
  let kept = 'hello';
  const Lent = () => (
    <textarea
      {...useTextBox({ value: 'hello', onEdit: (edit) => (kept = edit(kept)) })}
    />
  );
  const { unmount } = render(<Lent />);
  const box = screen.getByRole<HTMLTextAreaElement>('textbox');
  act(() => box.focus());
  fireEvent.compositionStart(box);
  type(box, 'helloに');
  expect(kept).toBe('hello');
  unmount();
  expect(kept).toBe('helloに');
});

it('saves text that is still being converted once when the page goes away', () => {
  const box = open();
  fireEvent.compositionStart(box);
  type(box, 'helloに');
  act(() => {
    store((text) => `theirs ${text}`);
  });
  act(() => {
    window.dispatchEvent(new Event('beforeunload'));
    window.dispatchEvent(new Event('pagehide'));
  });
  expect(stored).toBe('theirs helloに');
  // The page stayed after all.
  type(box, 'hello日本');
  fireEvent.compositionEnd(box);
  expect(stored).toBe('theirs hello日本');
});

it('saves only what is changed in a box somebody is in', () => {
  render(<Box />);
  const box = screen.getByRole<HTMLTextAreaElement>('textbox');
  type(box, 'machine');
  expect(stored).toBe('hello');
  expect(box).toHaveValue('hello');
  act(() => box.focus());
  type(box, 'hello, corrected');
  expect(stored).toBe('hello, corrected');
});

it('takes a box the app opened for one that nobody is in yet', () => {
  render(<Box />);
  const box = screen.getByRole<HTMLTextAreaElement>('textbox');
  act(() => focusUnasked(box));
  type(box, 'machine');
  expect(stored).toBe('hello');
  expect(box).toHaveValue('hello');
});

it('goes on with the own text when others replace it while typing', () => {
  vi.useFakeTimers();
  const box = open();
  type(box, '自分が');
  act(() => store(() => '相手が書いた'));
  // The next letters would otherwise end up behind theirs.
  expect(box).toHaveValue('自分が');
  act(() => vi.advanceTimersByTime(2500));
  type(box, '自分が書いた');
  expect(stored).toBe('自分が書いた');
  expect(box).toHaveValue('自分が書いた');
});

it.each([
  ['after a pause', () => vi.advanceTimersByTime(3000)],
  ['when the box is left', () => screen.getByRole('textbox').blur()],
])('shows what replaced the typed text %s', (_name, end) => {
  vi.useFakeTimers();
  const box = open();
  type(box, 'mine');
  act(() => store(() => ''));
  expect(box).toHaveValue('mine');
  act(() => void end());
  expect(box).toHaveValue('');
  expect(stored).toBe('');
});

it('shows at once what others type in another place', () => {
  const box = open();
  type(box, 'hello mine');
  act(() => store((text) => `theirs ${text}`));
  expect(box).toHaveValue('theirs hello mine');
  type(box, 'theirs hello mine too');
  act(() => store((text) => `more ${text}`));
  expect(box).toHaveValue('more theirs hello mine too');
});

it('goes on with a converted word when others replace the text after it', () => {
  const box = open();
  fireEvent.compositionStart(box);
  type(box, '自分が');
  fireEvent.compositionEnd(box);
  act(() => store(() => '相手が書いた'));
  fireEvent.compositionStart(box);
  type(box, '自分がかいた');
  type(box, '自分が書いた');
  fireEvent.compositionEnd(box);
  expect(stored).toBe('自分が書いた');
  expect(box).toHaveValue('自分が書いた');
});
