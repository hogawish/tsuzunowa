import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { eventBus } from '@colanode/client/lib/event-bus';
import { useNotUpToDate } from '@colanode/ui/hooks/use-not-up-to-date';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('eventBus', eventBus);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wait = (time: number) =>
  act(() => vi.advanceTimersByTimeAsync(time).then(() => {}));

it('leaves out what is over in a moment', async () => {
  const { result, rerender } = renderHook(
    (isWaiting: boolean) => useNotUpToDate('me', isWaiting),
    { initialProps: true }
  );
  await wait(4999);
  expect(result.current).toBe(false);
  rerender(false);
  rerender(true);
  await wait(4999);
  expect(result.current).toBe(false);
  await wait(1);
  expect(result.current).toBe(true);
  rerender(false);
  expect(result.current).toBe(false);
});

it('says so while a stream of this person cannot go on', async () => {
  const { result } = renderHook(() => useNotUpToDate('me', false));
  const blocked = (streamId: string, userId = 'me') =>
    act(() => eventBus.publish({ type: 'sync.blocked', streamId, userId }));
  const cleared = (streamId: string) =>
    act(() => eventBus.publish({ type: 'sync.blocked.cleared', streamId }));
  await blocked('other', 'somebody');
  expect(result.current).toBe(false);
  await blocked('one');
  await blocked('two');
  await cleared('one');
  expect(result.current).toBe(true);
  await cleared('two');
  expect(result.current).toBe(false);

  // The tab that read it can go away without a word.
  await blocked('one');
  await wait(149_000);
  expect(result.current).toBe(true);
  await wait(1000);
  expect(result.current).toBe(false);
});
