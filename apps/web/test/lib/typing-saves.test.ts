import type { Transaction } from '@tanstack/react-db';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { saveWhileTyping } from '@colanode/ui/lib/typing-saves';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  // Lets go of the page that a test left with something to save.
  window.dispatchEvent(new Event('pagehide'));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const setup = () => {
  const strategy = saveWhileTyping();
  const ends: Array<() => void> = [];
  const save = vi.fn(() => {
    const promise = new Promise<void>((resolve) => ends.push(resolve));
    return { isPersisted: { promise } } as unknown as Transaction;
  });
  return { type: () => strategy.execute(save as never), save, ends, strategy };
};

it('saves at a pause', async () => {
  const { type, save } = setup();
  type();
  await vi.advanceTimersByTimeAsync(400);
  type();
  await vi.advanceTimersByTimeAsync(499);
  expect(save).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(save).toHaveBeenCalledOnce();
});

it('saves in between while nobody pauses', async () => {
  const { type, save, ends } = setup();
  for (let time = 0; time < 5000; time += 100) {
    type();
    await vi.advanceTimersByTimeAsync(100);
    ends.splice(0).forEach((end) => end());
  }
  expect(save.mock.calls.length).toBeGreaterThanOrEqual(4);
});

it('waits for the save before, and then saves what was typed since', async () => {
  const { type, save, ends } = setup();
  type();
  await vi.advanceTimersByTimeAsync(500);
  type();
  await vi.advanceTimersByTimeAsync(5000);
  expect(save).toHaveBeenCalledOnce();
  ends[0]!();
  await vi.advanceTimersByTimeAsync(0);
  expect(save).toHaveBeenCalledTimes(2);
});

it('saves at once when the window is left', () => {
  const { type, save } = setup();
  type();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  expect(save).toHaveBeenCalledOnce();
});

it('goes on after a change that was taken back', async () => {
  const { type, save } = setup();
  save.mockImplementationOnce(() => {
    throw new Error('not pending');
  });
  type();
  await vi.advanceTimersByTimeAsync(500);
  type();
  await vi.advanceTimersByTimeAsync(500);
  expect(save).toHaveBeenCalledTimes(2);
});

it.each(['beforeunload', 'pagehide'])(
  'does not wait for the save before when the page goes away (%s)',
  async (sign) => {
    const { type, save } = setup();
    type();
    await vi.advanceTimersByTimeAsync(500);
    type();
    window.dispatchEvent(new Event(sign));
    expect(save).toHaveBeenCalledTimes(2);
    // The signs that follow have nothing left to save.
    window.dispatchEvent(new Event('pagehide'));
    expect(save).toHaveBeenCalledTimes(2);
  }
);
