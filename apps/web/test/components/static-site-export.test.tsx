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
let kept: object[] = [];
const executeMutation = vi.fn(async (input: { action: string }) => ({
  success: true,
  output: {
    action: input.action,
    ...(input.action === 'start-static-site' && {
      exportId: 'export',
      url: 'about:blank#ticket',
    }),
    ...(input.action === 'read-static-site' && { progress: current }),
    ...(input.action === 'keep-static-site' && { exportId: 'kept' }),
    ...(input.action === 'list-static-sites' && { exports: kept }),
    ...(input.action === 'download-static-site' && {
      url: 'about:blank#kept',
    }),
  },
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

it('only offers to update a folder where the browser can', async () => {
  await pass(100);
  expect(
    screen.getByRole('button', { name: 'Update a folder' })
  ).toBeDisabled();
  expect(screen.getByText(/needs Chrome or Edge/)).toBeInTheDocument();
});

it('prepares one on the server and downloads it when it is there', async () => {
  await pass(100);
  const startedAt = '2027-01-01T00:00:00.000Z';
  kept = [{ id: 'kept', startedAt, progress }];
  fireEvent.click(
    screen.getByRole('button', { name: 'Prepare on the server' })
  );
  await pass(100);
  expect(screen.getByText(/Attachments: 1 \/ 2/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
  const archive = {
    name: 'Home',
    size: 5_000_000,
    sha256: '',
    expiresAt: startedAt,
  };
  kept = [
    {
      id: 'kept',
      startedAt,
      progress: { ...progress, state: 'done', archive },
    },
  ];
  await pass(3100);
  fireEvent.click(screen.getByRole('button', { name: 'Download' }));
  await pass(100);
  expect(screen.getByTitle('Download')).toHaveAttribute(
    'src',
    'about:blank#kept'
  );
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await pass(100);
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  kept = [];
});
