import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { expect, it } from 'vitest';

import { useTextBox } from '@colanode/ui/hooks/use-text-box';

let store: (change: (current: string) => string) => void;
let stored = '';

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
  fireEvent.compositionStart(box);
  type(box, 'helloに');
  expect(kept).toBe('hello');
  unmount();
  expect(kept).toBe('helloに');
});
