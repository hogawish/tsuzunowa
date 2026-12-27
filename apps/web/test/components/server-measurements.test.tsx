import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import {
  type ServerMeasurementPoints,
  type ServerMeasurements as Measurements,
  serverMeasures,
} from '@colanode/core';
import { toCsv } from '@colanode/ui/components/accounts/usage/csv';
import {
  ServerMeasurements,
  summaryCsv,
} from '@colanode/ui/components/accounts/usage/server-measurements';

const missing = {
  since: null,
  latest: null,
  latestAt: null,
  average: null,
  total: null,
  p95: null,
  p95At: null,
  peak: null,
  peakAt: null,
  limit: null,
};
const measured: Record<string, Partial<Measurements['measures'][number]>> = {
  'app.cpu': {
    since: '2026-01-01T00:00:00.000Z',
    latest: 0.5,
    latestAt: '2026-01-02T23:59:30.000Z',
    average: 0.25,
    p95: 1.5,
    p95At: '2026-01-02T03:04:00.000Z',
    total: 9_000_000,
    peak: 3.75,
    peakAt: '2026-01-02T05:06:07.000Z',
    limit: 4,
  },
  'traffic.sent': {
    since: '2026-01-01T00:00:00.000Z',
    latest: 0,
    average: 0,
    total: 0,
    p95: 0,
    p95At: '2026-01-02T03:04:00.000Z',
    peak: 0,
    peakAt: '2026-01-02T03:04:00.000Z',
  },
};
const data: Measurements = {
  range: '7d',
  from: '2025-12-27T00:00:00.000Z',
  to: '2026-01-03T00:00:00.000Z',
  measures: Object.keys(serverMeasures).map((id) => ({
    id,
    ...missing,
    ...measured[id],
  })),
};
const points: ServerMeasurementPoints = {
  range: '7d',
  minutes: 60,
  from: '2026-01-02T00:20:00.000Z',
  to: '2026-01-02T02:40:00.000Z',
  points: [
    {
      at: '2026-01-02T01:00:00.000Z',
      average: 1,
      peak: 4,
      peakAt: '2026-01-02T01:02:03.000Z',
    },
  ],
};

const executeQuery = vi.fn();
const show = (enabled = true, shown = data) => {
  executeQuery.mockImplementation(async (input: { type: string }) =>
    input.type === 'server.measurements' ? shown : points
  );
  window.colanode = { executeQuery } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ServerMeasurements accountId="account" enabled={enabled} />
    </QueryClientProvider>
  );
};
const rowOf = (name: string, index = 0) =>
  screen.getAllByText(name)[index]!.closest('tr')!;
beforeEach(() => vi.clearAllMocks());

it('shows busy times, and tells zero from what was not measured', async () => {
  show();
  await screen.findByText('Application container');
  const cpu = rowOf('CPU');
  for (const text of ['0.5 cores', '0.25 cores', '1.5 cores', '3.75 cores'])
    expect(cpu).toHaveTextContent(text);
  expect(within(cpu).getByText('4 cores')).toBeVisible();
  expect(cpu).toHaveTextContent(/Every 30 seconds, since/);

  expect(rowOf('Network, sent')).toHaveTextContent(
    'Not measured. The application does not run in a container'
  );
  // This one was read, and nothing was sent.
  expect(rowOf('Sent')).toHaveTextContent('0 B/s');
  expect(rowOf('Sent')).not.toHaveTextContent('Not measured');
  expect(screen.queryByText(/whole server/i)).toBeNull();
});

it('says why there is nothing and how to start, instead of an empty table', async () => {
  show(false, {
    ...data,
    measures: data.measures.map(({ id }) => ({ id, ...missing })),
  });
  expect(
    await screen.findByText(/because usage recording is off/)
  ).toHaveTextContent('TSUZUNOWA_USAGE_ENABLED=true');
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByRole('img')).toBeNull();
});

it('draws the chosen measure with gaps', async () => {
  show();
  await screen.findByRole('img', { name: /Sent, traffic with people/ });
  fireEvent.click(screen.getByRole('button', { name: 'CPU' }));
  const chart = await screen.findByRole('img', {
    name: /CPU, application container/,
  });
  expect(chart).toHaveAccessibleName(
    'CPU, application container. Latest: Average 1 cores, Highest 4 cores.'
  );
  expect(chart.querySelectorAll('[data-gap]')).toHaveLength(2);
  expect(executeQuery).toHaveBeenLastCalledWith({
    type: 'server.measurements.points',
    accountId: 'account',
    range: '7d',
    measure: 'app.cpu',
  });
});

it('writes CSV that a spreadsheet can calculate with', () => {
  const [head, ...rows] = summaryCsv(data);
  expect(rows).toHaveLength(Object.keys(serverMeasures).length);
  for (const row of rows) expect(row).toHaveLength(head!.length);
  const lines = toCsv([head!, ...rows]).split('\r\n');
  expect(lines).toContain(
    'Application container,CPU,cores,30,2026-01-01 00:00:00,2025-12-27 00:00:00,2026-01-03 00:00:00,0.5,2026-01-02 23:59:30,0.25,9000000,µs,1.5,2026-01-02 03:04:00,3.75,2026-01-02 05:06:07,4'
  );
  expect(lines).toContain(
    'Application container,"Network, sent",bytes/s,30,No record,2025-12-27 00:00:00,2026-01-03 00:00:00,,,,,,,,,,'
  );
  // Workspace names are free text.
  expect(toCsv([['=1+1', 'a "b", c', -1]])).toBe(`'=1+1,"a ""b"", c",-1\r\n`);
});
