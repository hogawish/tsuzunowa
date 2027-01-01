import { renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { useConnectionWake } from '@colanode/ui/hooks/use-connection-wake';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('reports the network and the page coming back, and nothing else', async () => {
  const executeMutation = vi.fn(async () => {
    throw new Error('The local database did not respond.');
  });
  Object.assign(window, { colanode: { executeMutation } });
  const visible = vi
    .spyOn(document, 'visibilityState', 'get')
    .mockReturnValue('hidden');
  const reasons = () =>
    executeMutation.mock.calls.map(
      ([input]: unknown[]) => (input as { reason: string }).reason
    );
  const { unmount } = renderHook(() => useConnectionWake());

  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('offline'));
  expect(reasons()).toEqual([]);

  window.dispatchEvent(new Event('online'));
  visible.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('focus'));
  expect(reasons()).toEqual(['online', 'shown', 'shown']);

  unmount();
  window.dispatchEvent(new Event('online'));
  window.dispatchEvent(new Event('focus'));
  expect(reasons()).toHaveLength(3);
});
