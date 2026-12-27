import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { StaticSiteExport } from '@colanode/ui/components/pages/static-site-export';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

const progress = {
  state: 'writing',
  pages: 0,
  totalPages: 3,
  files: 1,
  totalFiles: 2,
  bytes: 0,
  totalBytes: 0,
  problems: [],
  problemCount: 0,
};
let current: object;
const executeMutation = vi.fn(async (input: { action: string }) => ({
  success: true,
  output:
    input.action === 'start-static-site'
      ? { action: input.action, exportId: 'export', url: 'about:blank#ticket' }
      : { action: input.action, progress: current },
}));
const pass = (ms: number) =>
  act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  vi.useFakeTimers();
  executeMutation.mockClear();
  window.colanode = { executeMutation } as never;
  render(
    <WorkspaceContext.Provider value={{ userId: 'me' } as never}>
      <StaticSiteExport nodeId="page" disabled={false} />
    </WorkspaceContext.Provider>
  );
});
afterEach(() => vi.useRealTimers());

const start = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Download web pages' }));
  // Once for the answer with the address, then for the first look.
  await pass(100);
  await pass(1100);
};

it('leaves hidden rows out unless asked, and shows what is missing', async () => {
  current = progress;
  await start();
  expect(executeMutation).toHaveBeenCalledWith({
    type: 'page.share',
    action: 'start-static-site',
    pageId: 'page',
    everything: false,
    maxFileSize: null,
    userId: 'me',
  });
  expect(screen.getByTitle('Download')).toHaveAttribute(
    'src',
    'about:blank#ticket'
  );
  expect(screen.getByRole('status')).toHaveTextContent('Attachments: 1 / 2');
  current = {
    ...progress,
    state: 'done',
    problemCount: 1,
    problems: [{ page: 'A page', file: 'a.bin', reason: 'Lost' }],
  };
  await pass(3100);
  expect(screen.getByRole('alert')).toHaveTextContent('1 file could not be');
  expect(screen.getByText(/A page — a.bin: Lost/)).toBeInTheDocument();
  const calls = executeMutation.mock.calls.length;
  await pass(10_000);
  expect(executeMutation).toHaveBeenCalledTimes(calls);
});

it('gives up on a download that never starts', async () => {
  current = { ...progress, state: 'waiting' };
  await start();
  await pass(90_000);
  expect(screen.getByRole('alert')).toHaveTextContent('did not start');
  expect(
    screen.getByRole('button', { name: 'Download web pages' })
  ).toBeEnabled();
});
