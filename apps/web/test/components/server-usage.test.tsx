import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import {
  cloudPriceItems,
  type CloudPlan,
  type UsageOverview,
  type UsageSeries,
} from '@colanode/core';
import { ServerUsage } from '@colanode/ui/components/accounts/usage/server-usage';
import { axisTop } from '@colanode/ui/components/accounts/usage/usage-chart';

const stored = vi.hoisted(() => ({ set: vi.fn() }));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, stored.set],
}));

const gb = 1024 ** 3;
const plan = (id: string, usd: number): CloudPlan => ({
  id,
  name: 'Cloud ' + id,
  externalObjectStorage: false,
  freeEgressGb: 0,
  prices: Object.fromEntries(
    cloudPriceItems.map((item) => [
      item,
      {
        usd,
        detail: 'Test price',
        sourceUrl: 'https://example.com/prices',
        checkedAt: '2026-01-02',
      },
    ])
  ) as CloudPlan['prices'],
});
const blank: UsageOverview = {
  enabled: true,
  recordingSince: null,
  current: null,
  database: { bytes: gb, indexBytes: gb / 4 },
  storage: { type: 's3', disk: null },
  activeAccounts: 5,
  recentTraffic: null,
  growth: { week: null, month: null },
  warnPercent: 80,
  criticalPercent: 95,
  limits: [],
  plans: [plan('one', 1), plan('two', 2)],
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
  recentTraffic: { days: 15, rxBytes: gb, txBytes: 5 * gb },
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
  executeQuery.mockImplementation(async (input: { type: string }) =>
    input.type === 'server.usage' ? overview : shown
  );
  window.colanode = { executeQuery } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ServerUsage accountId="account" />
    </QueryClientProvider>
  );
};
beforeEach(() => vi.clearAllMocks());

it('says that recording is off or has not started, instead of zero', async () => {
  show({ ...blank, enabled: false });
  expect(await screen.findByText(/Usage recording is off/)).toHaveTextContent(
    'TSUZUNOWA_USAGE_ENABLED=true'
  );
  expect(screen.getAllByText('Not recorded')).toHaveLength(3);
  expect(screen.queryByText('0 B')).toBeNull();
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.getByText(/The estimate is too low until/)).toHaveTextContent(
    'Attachments, GB; Traffic out, GB a month; First sync, GB per device'
  );
});

it('warns with a dated forecast', async () => {
  show({
    ...recorded,
    limits: [
      {
        id: 'disk',
        usedBytes: 90 * gb,
        limitBytes: 100 * gb,
        usedPercent: 90,
        level: 'warning',
        reach: { earliest: '2026-03-01T00:00:00.000Z', latest: null },
      },
      {
        id: 'database',
        usedBytes: gb,
        limitBytes: 100 * gb,
        usedPercent: 1,
        level: 'ok',
        reach: null,
      },
    ],
  });
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Disk that holds attachments: filling up');
  expect(alert).toHaveTextContent('Could be full around');
  expect(alert).toHaveTextContent('(90%)');
  expect(
    screen.getByText('A forecast needs at least two days of records.')
  ).toBeVisible();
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

it('estimates from records, and lets a price and the yen rate be changed', async () => {
  show(recorded);
  const estimate = await screen.findByRole('region', {
    name: 'Cloud cost estimate',
  });
  const inside = within(estimate);
  // 5 GB over 15 days is 10 GB a month.
  expect(inside.getByLabelText('Traffic out, GB a month')).toHaveAttribute(
    'placeholder',
    '10'
  );
  const total = () =>
    inside.getByText('Total').closest('tr')!.lastChild!.textContent;
  const before = total();
  expect(before).toContain('$');
  fireEvent.change(
    inside.getByLabelText('Application server, high, US dollars'),
    { target: { value: '100' } }
  );
  expect(total()).not.toBe(before);
  expect(total()).toContain('$7');
  fireEvent.change(inside.getByLabelText('Yen per US dollar'), {
    target: { value: '150' },
  });
  expect(total()).toContain('¥');
  expect(stored.set).toHaveBeenLastCalledWith({
    values: { 'price.one.appServerHigh': '100', yenPerDollar: '150' },
  });
  expect(inside.getAllByRole('link')[0]).toHaveAttribute(
    'href',
    'https://example.com/prices'
  );
  fireEvent.click(inside.getByRole('radio', { name: 'Cloud two' }));
  expect(inside.getByText('Cloud two, a month')).toBeVisible();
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
      attachments: {
        serverFiles: 2,
        serverBytes: gb,
        movedFiles: 1,
        movedBytes: 3 * gb,
        keptCopyBytes: gb / 2,
      },
    },
    {
      ...series,
      capacity: [
        { ...series.capacity[0]!, fileBytes: 4 * gb, movedFileBytes: 3 * gb },
      ],
    }
  );
  const tile = async (label: string) =>
    (await screen.findByText(label)).parentElement!;
  expect(await tile('Attachments on this server')).toHaveTextContent(
    /1 GB2 files, measured now\. Copies of moved files that are still here take up 512 MB more/
  );
  expect(await tile('Attachments in external storage')).toHaveTextContent(
    /3 GB1 files/
  );
  expect(await screen.findAllByText('In external storage')).not.toEqual([]);
});
