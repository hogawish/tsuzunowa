import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { BackupRun, BackupStatus } from '@colanode/core';
import { ServerBackups } from '@colanode/ui/components/accounts/server-backups';

const good: BackupRun = {
  finishedAt: '2027-01-05T04:31:00.000Z',
  result: 'success',
  error: null,
  warnings: ['3 attachments are in external storages'],
  day: '2027-01-05_043000',
  attachments: 1234,
  sentFiles: 2,
  sentBytes: 2048,
  pausedSeconds: 0.6,
  seconds: 95,
};
const bad: BackupRun = {
  ...good,
  finishedAt: '2027-01-06T04:31:00.000Z',
  result: 'failure',
  error: 'Not enough disk space',
  warnings: [],
  day: null,
  attachments: null,
  sentFiles: null,
  sentBytes: null,
  pausedSeconds: null,
  seconds: null,
};
const recorded: BackupStatus = {
  state: 'recorded',
  overdue: false,
  lastSuccessAt: good.finishedAt,
  maxAgeHours: 36,
  checkedAt: '2027-01-06T05:00:00.000Z',
  runs: [bad, good],
  days: ['2027-01-05_043000', '2027-01-04_043000'],
};

const show = (answer: BackupStatus | Error) => {
  window.colanode = {
    executeQuery: vi.fn(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    }),
  } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ServerBackups accountId="account" />
    </QueryClientProvider>
  );
};
afterEach(cleanup);

it('shows the last success, every run with its reason, and the days', async () => {
  show(recorded);
  expect(await screen.findByText('Not older than 36 hours.')).toBeVisible();
  const rows = within(screen.getByRole('table'))
    .getAllByRole('row')
    .map((row) => row.textContent);
  expect(rows[1]).toContain('Failed––––');
  expect(rows[2]).toBe('Not enough disk space');
  expect(rows[3]).toMatch(/Succeeded1,234.*2 min0\.6 s$/);
  expect(rows[4]).toBe('Attention: 3 attachments are in external storages');
  expect(screen.getAllByRole('listitem').map((day) => day.textContent)).toEqual(
    ['2027-01-05 04:30', '2027-01-04 04:30']
  );
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it('warns when the last success is too old', async () => {
  show({ ...recorded, overdue: true });
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Too old: this is more than 36 hours ago.'
  );
});

const nothing: BackupStatus = {
  ...recorded,
  state: 'none',
  overdue: true,
  lastSuccessAt: null,
  maxAgeHours: null,
  runs: [],
  days: null,
};

it('says that there is none yet', async () => {
  show(nothing);
  expect(
    await screen.findByText('There is no complete backup yet.')
  ).toBeVisible();
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByText('Days that can be restored')).toBeNull();
});

it('says that the record cannot be read, which is not the same', async () => {
  show({ ...nothing, state: 'unreadable' });
  expect(await screen.findByRole('alert')).toHaveTextContent('cannot be read');
  expect(screen.queryByText('There is no complete backup yet.')).toBeNull();
});

it('says that the server did not answer', async () => {
  show(new Error('Offline'));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Could not load the backups.'
  );
});
