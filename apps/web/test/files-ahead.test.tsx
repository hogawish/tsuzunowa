import { act, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FileBlock } from '@colanode/ui/components/files/file-block';
import { useFilesAhead } from '@colanode/ui/hooks/use-files-ahead';

vi.mock('@tanstack/react-db', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useLiveQuery: () => ({ data: undefined, isLoading: false }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'viewer', collections: {} }),
}));

const answers: string[] = [];
const executeMutation = vi.fn(async () => ({
  success: true,
  output: { status: answers.shift() ?? 'failed' },
}));
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('colanode', { executeMutation });
});
afterEach(() => {
  answers.length = 0;
  executeMutation.mockClear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('goes on asking until there is an answer, then stops', async () => {
  answers.push('failed', 'failed', 'ready');
  const hook = renderHook(() => useFilesAhead('viewer', 'parent', 'page'));
  expect(hook.result.current).toBe('asking');
  await wait(0);
  expect(hook.result.current).toBe('offline');
  await wait(4_000);
  expect(hook.result.current).toBe('here');
  await wait(120_000);
  expect(executeMutation).toHaveBeenCalledTimes(3);
});

it('asks for nothing while the file is here, and stops once off screen', async () => {
  const hook = renderHook(
    ({ wanted }) => useFilesAhead('viewer', 'id', 'file', wanted),
    { initialProps: { wanted: false } }
  );
  await wait(60_000);
  expect(executeMutation).not.toHaveBeenCalled();
  hook.rerender({ wanted: true });
  await wait(0);
  expect(executeMutation).toHaveBeenCalledTimes(1);
  hook.unmount();
  await wait(60_000);
  expect(executeMutation).toHaveBeenCalledTimes(1);
});

it('does not call a file unavailable before the server has said so', async () => {
  answers.push('failed', 'missing');
  const { container } = render(<FileBlock id="file" />);
  expect(container.querySelector('[data-export-file-loading]')).toBeTruthy();
  await wait(0);
  expect(container.textContent).toContain('not on this device yet');
  await wait(1_000);
  expect(
    container.querySelector('[data-export-file-unavailable]')
  ).toBeTruthy();
  expect(container.textContent).toBe('');
});
