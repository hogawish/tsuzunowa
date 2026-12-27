import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import {
  type UsageOverview,
  usageOverviewSchema,
  type UsageSeries,
} from '@colanode/core';
import { ServerUsage } from '@colanode/ui/components/accounts/usage/server-usage';
import { scopesCsv } from '@colanode/ui/components/accounts/usage/server-usage';
import { axisTop } from '@colanode/ui/components/accounts/usage/usage-chart';

const gb = 1024 ** 3;
const blank: UsageOverview = {
  enabled: true,
  recordingSince: null,
  current: null,
  storage: {
    type: 'file',
    attachments: { files: 3, bytes: 2 * gb },
    uploading: { files: 1, bytes: gb / 2 },
    copyBytes: 0,
    external: null,
    database: { bytes: gb, indexBytes: gb / 4, logBytes: gb / 2 },
  },
  disks: [
    { holds: ['attachments', 'database'], freeBytes: 160 * gb, level: 'ok' },
  ],
  unseen: [],
  chosenLimits: [],
};
const capacity = {
  nodes: 10,
  records: 4,
  files: 3,
  nodeBytes: 1024,
  documentBytes: 1024,
  fileBytes: 2 * gb,
  movedFileBytes: 0,
  historyBytes: 4096,
};
const recorded: UsageOverview = {
  ...blank,
  recordingSince: '2026-01-01T00:00:00.000Z',
  current: { ...capacity, sampledAt: '2026-01-01T02:00:00.000Z' },
};
const series: UsageSeries = {
  range: '24h',
  minutes: 60,
  from: '2026-01-01T00:00:00.000Z',
  to: '2026-01-01T04:00:00.000Z',
  workspace: null,
  space: null,
  recorded: ['2026-01-01T01:00:00.000Z', '2026-01-01T02:00:00.000Z'],
  capacity: [{ ...capacity, at: '2026-01-01T02:00:00.000Z' }],
  traffic: [{ at: '2026-01-01T01:00:00.000Z', rxBytes: 1, txBytes: 2 }],
  children: [
    { id: 'w1', name: 'Example', capacity, rxBytes: 1, txBytes: 2 },
    {
      id: 'w2',
      name: null,
      deleted: true,
      capacity: null,
      rxBytes: 0,
      txBytes: 1,
    },
  ],
};

const executeQuery = vi.fn();
const show = (overview: UsageOverview, shown = series) => {
  executeQuery.mockImplementation(async (input: { type: string }) => {
    if (input.type === 'server.measurements') throw new Error('Not here');
    return input.type === 'server.usage' ? overview : shown;
  });
  window.colanode = { executeQuery } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ServerUsage accountId="account" />
    </QueryClientProvider>
  );
};
beforeEach(() => vi.clearAllMocks());

const rowOf = async (label: string | RegExp) =>
  (await screen.findByText(label)).closest('tr')!;

it('measures now without a record, and says that there is none', async () => {
  show({ ...blank, enabled: false });
  expect(
    await screen.findByText(/^The sizes and the free space below/)
  ).toHaveTextContent('TSUZUNOWA_USAGE_ENABLED=true');
  expect(await rowOf('Attachments')).toHaveTextContent('3 files2 GB');
  expect(await rowOf('Unfinished uploads')).toHaveTextContent('512 MB');
  expect(await rowOf('Database')).toHaveTextContent('256 MB of it indexes1 GB');
  expect(await rowOf('Total on this server, as measured')).toHaveTextContent(
    '4 GB'
  );
  expect(await rowOf(/^Backups/)).toHaveTextContent('Not measured');
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Download CSV' })).toBeNull();
});

it('refreshes every part of the page', async () => {
  show(recorded);
  await screen.findByRole('img', { name: /Traffic an hour/ });
  const asked = () => executeQuery.mock.calls.map(([input]) => input.type);
  executeQuery.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() =>
    expect(asked().toSorted()).toEqual([
      'server.measurements',
      'server.usage',
      'server.usage.series',
    ])
  );
});

it('gives free space apart from what this Tsuzunowa uses', async () => {
  show(blank);
  const space = await screen.findByRole('region', { name: 'Free disk space' });
  expect(space).toHaveTextContent(
    'Disk that holds the attachments and the databaseFree: 160 GB'
  );
  // Not a share of the disk, which other things fill as well.
  expect(space).not.toHaveTextContent('%');
  expect(screen.queryByRole('alert', { name: /Free/ })).toBeNull();
  cleanup();

  show({
    ...blank,
    storage: {
      ...blank.storage,
      uploading: { files: 1, bytes: null },
      database: { ...blank.storage.database, logBytes: null },
    },
    disks: [{ holds: ['attachments'], freeBytes: gb, level: 'critical' }],
    unseen: ['database'],
  });
  expect(await screen.findByText(/Free: 1 GB/)).toHaveTextContent(
    'almost none left'
  );
  expect(screen.getByText(/Not measured for the database/)).toHaveTextContent(
    'cannot see that disk'
  );
  for (const label of ['Unfinished uploads', 'Write-ahead log of the database'])
    expect(await rowOf(label)).toHaveTextContent('Not measured');
});

it('warns about a limit that the operator chose, without a date', async () => {
  show({
    ...recorded,
    chosenLimits: [
      {
        id: 'database',
        usedBytes: 90 * gb,
        limitBytes: 100 * gb,
        usedPercent: 90,
        level: 'warning',
      },
    ],
  });
  const text = await screen.findByText('Limit for the database: coming close');
  const alert = text.closest('[role=alert]')!;
  expect(alert).toHaveTextContent('90 GB of 100 GB (90%)');
  expect(alert).not.toHaveTextContent(/full|20\d\d/i);
});

it('downloads the readings of whole days', async () => {
  const fetched = vi.fn(async () => new Response('Time\r\n'));
  vi.stubGlobal('fetch', fetched);
  URL.createObjectURL = vi.fn(() => 'blob:readings');
  const saved = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe(
        'server-readings-2026-01-02-to-2026-01-03.csv'
      );
    });
  show(recorded);
  executeQuery.mockImplementation(async (input: { type: string }) => {
    if (input.type === 'server.readings.request')
      return { url: 'http://server/readings.csv', headers: { a: 'b' } };
    if (input.type === 'server.usage') return recorded;
    throw new Error('Not here');
  });
  fireEvent.change(await screen.findByLabelText('From'), {
    target: { value: '2026-01-02' },
  });
  fireEvent.change(screen.getByLabelText('To'), {
    target: { value: '2026-01-03' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
  await vi.waitFor(() => expect(saved).toHaveBeenCalled());
  expect(executeQuery).toHaveBeenCalledWith({
    type: 'server.readings.request',
    accountId: 'account',
    from: new Date('2026-01-02T00:00:00').toISOString(),
    to: new Date('2026-01-04T00:00:00').toISOString(),
  });
  expect(fetched).toHaveBeenCalledWith(
    'http://server/readings.csv',
    expect.objectContaining({ headers: { a: 'b' } })
  );
  saved.mockRestore();
  vi.unstubAllGlobals();
});

it('shows use and limits without an estimate, whatever older apps are sent', async () => {
  show(
    usageOverviewSchema.parse({
      ...recorded,
      chosenLimits: [
        {
          id: 'attachments',
          usedBytes: 2 * gb,
          limitBytes: 10 * gb,
          usedPercent: 20,
          level: 'ok',
        },
      ],
      limits: [
        {
          id: 'disk',
          usedBytes: 90 * gb,
          limitBytes: 100 * gb,
          usedPercent: 90,
          level: 'warning',
          reach: null,
        },
      ],
      activeAccounts: 0,
      recentTraffic: null,
      growth: { week: null, month: null },
      plans: [],
    })
  );
  expect(await screen.findByText(/^2 GB of 10 GB/)).toBeVisible();
  expect(await rowOf('Database')).toHaveTextContent('1 GB');
  expect(screen.queryByText(/90 GB of 100 GB/)).toBeNull();
  expect(screen.queryByText(/cost|estimate|price/i)).toBeNull();
});

it('draws gaps apart from zero and opens a Workspace', async () => {
  show(recorded);
  const traffic = await screen.findByRole('img', { name: /Traffic an hour/ });
  // Four hours: two recorded, one of them without any traffic.
  expect(traffic.querySelectorAll('[data-gap]')).toHaveLength(2);
  expect(
    screen
      .getByRole('img', { name: /Attachments/ })
      .querySelectorAll('[data-gap]')
  ).toHaveLength(3);
  expect(screen.getByText('Deleted Workspace')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Example' }));
  expect(executeQuery).toHaveBeenLastCalledWith({
    type: 'server.usage.series',
    accountId: 'account',
    range: '7d',
    workspaceId: 'w1',
  });
});

it('tells a hidden Space from a deleted one, in the list and the path', async () => {
  const workspace = { id: 'w1', name: 'Example' };
  const row = { capacity, rxBytes: 0, txBytes: 0 };
  show(recorded, {
    ...series,
    workspace,
    children: [
      { id: 's1', name: 'Open', ...row },
      { id: 's2', name: null, hidden: true, ...row },
      { id: 's3', name: null, deleted: true, ...row },
    ],
  });
  for (const name of ['Open', 'Name hidden · s2', 'Deleted Space'])
    expect(await screen.findByRole('button', { name })).toBeVisible();
  expect(screen.getByText(/that you cannot open is hidden/)).toBeVisible();
  cleanup();

  for (const [space, name] of [
    [{ id: 's1', name: 'Open' }, 'Open'],
    [{ id: 's2', name: null, hidden: true }, 'Name hidden · s2'],
    [{ id: 's3', name: null, deleted: true }, 'Deleted Space'],
  ] as const) {
    show(recorded, { ...series, workspace, space, children: [] });
    const path = await screen.findByRole('navigation', { name: 'Usage level' });
    expect(await within(path).findByText(name)).toBeVisible();
    cleanup();
  }
});

it('rounds the axis up to a whole step', () => {
  expect(axisTop(1)).toBe(1);
  expect(axisTop(900)).toBe(1024);
  expect(axisTop(3 * gb)).toBe(4 * gb);
});

it('tells apart what is on the server and what is in external storage', async () => {
  show(
    {
      ...recorded,
      storage: {
        ...recorded.storage,
        attachments: { files: 2, bytes: gb },
        copyBytes: gb / 2,
        external: { files: 1, bytes: 3 * gb },
      },
    },
    {
      ...series,
      capacity: [
        { ...series.capacity[0]!, fileBytes: 4 * gb, movedFileBytes: 3 * gb },
      ],
    }
  );
  expect(await rowOf('Copies of moved attachments')).toHaveTextContent(
    '512 MB'
  );
  // 1 GB, half a GB each of uploads, copies and log, and 1 GB of database.
  expect(await rowOf('Total on this server, as measured')).toHaveTextContent(
    '3.5 GB'
  );
  expect(await rowOf('Attachments in external storage')).toHaveTextContent(
    '1 file3 GB'
  );
  expect(await screen.findAllByText('In external storage')).not.toEqual([]);
});

it('exports the table of Workspaces, and leaves unknown sizes empty', () => {
  const [head, first, second] = scopesCsv(series, series.children);
  expect(head![0]).toBe('Workspace');
  expect(first).toEqual([
    'Example',
    'w1',
    '2026-01-01 00:00:00',
    '2026-01-01 04:00:00',
    3,
    2 * gb,
    0,
    10,
    2048,
    4096,
    2,
    1,
  ]);
  expect(second!.slice(0, 2)).toEqual(['Deleted Workspace', 'w2']);
  expect(second!.slice(4, 10)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    null,
    undefined,
  ]);
});
