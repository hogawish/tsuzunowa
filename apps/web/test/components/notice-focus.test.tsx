import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { Toaster } from '@colanode/ui/components/ui/sonner';

const user = userEvent.setup();
const button = (name: string) => screen.getByRole('button', { name });
const text = () => screen.getByLabelText<HTMLInputElement>('Text');
const search = () => screen.getByLabelText<HTMLInputElement>('Search');
const gone = () =>
  waitFor(() => expect(screen.queryByText('Not saved')).toBeNull());

let id: string | number;
beforeEach(async () => {
  // Missing in JSDOM, and used for swiping a notice away.
  Element.prototype.setPointerCapture = () => {};
  render(
    <>
      <input aria-label="Text" defaultValue="abcd" />
      <input aria-label="Search" />
      <Toaster />
    </>
  );
  text().focus();
  text().setSelectionRange(2, 2);
  act(() => {
    // It stays in the list, as the notice that follows does in the app.
    toast('Something else', { duration: Infinity });
    id = toast.error('Not saved', {
      duration: Infinity,
      closeButton: true,
      cancel: <button onClick={vi.fn()}>Copy</button>,
      action: { label: 'Again', onClick: vi.fn() },
    });
  });
  await screen.findByText('Not saved');
});
afterEach(async () => {
  act(() => void toast.dismiss());
  await waitFor(() =>
    expect(document.querySelector('[data-sonner-toast]')).toBeNull()
  );
  cleanup();
});

it.each(['Again', 'Copy'])(
  'typing goes on after a click on %s',
  async (name) => {
    await user.click(button(name));
    await user.keyboard('X');
    expect(text().value).toBe('abXcd');
    act(() => void toast.dismiss(id));
    await gone();
    await user.keyboard('Y');
    expect(text().value).toBe('abXYcd');
  }
);

it('goes back to the text when a notice used by keyboard closes', async () => {
  act(() => button('Copy').focus());
  await user.keyboard('{Enter}');
  // The next button is one Tab away.
  expect(document.activeElement).toBe(button('Copy'));
  act(() => void toast.dismiss(id));
  await waitFor(() => expect(document.activeElement).toBe(text()));
  await gone();
  await user.keyboard('X');
  expect(text().value).toBe('abXcd');
});

it('leaves someone who went elsewhere where they are', async () => {
  act(() => button('Copy').focus());
  await user.click(search());
  expect(document.activeElement).toBe(search());
  act(() => void toast.dismiss(id));
  await gone();
  expect(document.activeElement).toBe(search());
});

it('does not take the focus when it closes by itself', async () => {
  await user.click(search());
  act(() => void toast.dismiss(id));
  await gone();
  expect(document.activeElement).toBe(search());
});
