import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import type {
  IpRestrictionPreview,
  IpRestrictionSettings,
} from '@colanode/core';
import { IpRestrictionSettings as Screen } from '@colanode/ui/components/accounts/ip-restriction-settings';
import { ServerRefusal } from '@colanode/ui/components/servers/server-refusal';

const fixture = vi.hoisted(() => ({}) as Record<string, unknown>);
const context = vi.hoisted(() => ({
  app: { type: 'web' },
  server: { attributes: {} as Record<string, unknown> },
}));
vi.mock('@colanode/ui/collections', () => ({ collections: fixture }));
vi.mock('@colanode/ui/contexts/app', () => ({ useApp: () => context.app }));
vi.mock('@colanode/ui/contexts/server', () => ({
  useServer: () => context.server,
}));

const office = { name: 'Office', cidr: '192.0.2.0/24' };
const base: IpRestrictionSettings = {
  enabled: false,
  ranges: [],
  version: 3,
  confirmBy: null,
  confirmInMs: null,
  previous: null,
  suspended: false,
  address: '192.0.2.7',
  obstacle: null,
  sharedAddress: null,
  verification: { password: true, google: false },
  waitingServers: 0,
  history: [],
  nextCursor: null,
};
const fine: IpRestrictionPreview = {
  address: '192.0.2.7',
  includesYou: true,
  problem: null,
  days: 30,
  people: 0,
  devices: 0,
  blockedDevices: [],
  blockedKeys: [],
  unknownKeys: 0,
};

let settings: IpRestrictionSettings;
let preview: IpRestrictionPreview;
const executeMutation = vi.fn();
const executeQuery = vi.fn(async ({ type }: { type: string }) =>
  type === 'ip-restriction.get' ? settings : preview
);

beforeEach(() => {
  settings = base;
  preview = fine;
  executeMutation.mockReset();
  executeQuery.mockClear();
  context.server.attributes = {};
  window.colanode = { executeQuery, executeMutation } as never;
});

const open = async (address = '192.0.2.7') => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Screen accountId="operator" />
    </QueryClientProvider>
  );
  await screen.findByText(address);
};
const click = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name }));
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const toggle = () => screen.getByRole('checkbox', { name: /Refuse all other/ });

it('turns the restriction on after a review and a password', async () => {
  preview = {
    ...fine,
    people: 1,
    devices: 3,
    blockedDevices: [
      {
        accountId: 'someone',
        name: 'Remote person',
        email: 'remote@example.com',
        platform: 'web',
        address: '198.51.100.9',
        lastUsedAt: '2026-01-02T03:04:05.000Z',
      },
    ],
    blockedKeys: [
      {
        id: 'key',
        kind: 'agent',
        name: 'Importer',
        owner: 'Someone',
        address: '198.51.100.10',
        lastUsedAt: '2026-01-02T03:04:05.000Z',
      },
    ],
    unknownKeys: 2,
  };
  await open();
  click('Add addresses');
  type('Name 1', office.name);
  type('Address or range 1', office.cidr);
  fireEvent.click(toggle());
  click('Review change');

  expect(await screen.findByText(/3 devices/)).toHaveTextContent('1 person');
  expect(screen.getByText(/Remote person/)).toHaveTextContent('198.51.100.9');
  expect(screen.getByText(/Importer/)).toHaveTextContent('Agent key');
  expect(screen.getByText(/addresses of 2 keys/)).toBeVisible();

  const save = screen.getByRole('button', { name: 'Turn on' });
  expect(save).toBeDisabled();
  type('Your current password', 'secret');
  settings = {
    ...base,
    enabled: true,
    ranges: [office],
    version: 4,
    confirmBy: '2026-01-02T03:14:05.000Z',
    confirmInMs: 600_000,
    previous: { enabled: false, ranges: [] },
  };
  executeMutation.mockResolvedValue({
    success: true,
    output: { version: 4, confirmBy: settings.confirmBy },
  });
  fireEvent.click(save);

  expect(await screen.findByText(/Keep the new settings/)).toBeVisible();
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
    type: 'ip-restriction.change',
    accountId: 'operator',
    enabled: true,
    ranges: [office],
    expectedVersion: 3,
    currentPassword: 'secret',
  });
  // Nothing else can be changed until this one is kept or undone.
  expect(screen.queryByRole('checkbox')).toBeNull();

  executeMutation.mockResolvedValue({
    success: true,
    output: { version: 5, confirmBy: null },
  });
  settings = { ...settings, version: 5, confirmBy: null, previous: null };
  click('Keep');
  expect(await screen.findByText('The new settings stay.')).toBeVisible();
  expect(executeMutation).toHaveBeenLastCalledWith({
    type: 'ip-restriction.finish',
    accountId: 'operator',
    keep: true,
    expectedVersion: 4,
  });
});

it('does not offer to save a list that shuts the operator out', async () => {
  preview = { ...fine, includesYou: false };
  await open();
  click('Add addresses');
  type('Address or range 1', '198.51.100.0/24');
  fireEvent.click(toggle());
  click('Review change');
  expect(await screen.findByText(/shut yourself out/)).toHaveTextContent(
    '192.0.2.7'
  );
  expect(screen.queryByLabelText('Your current password')).toBeNull();
});

it('explains why it cannot be turned on, but always lets it be turned off', async () => {
  settings = {
    ...base,
    obstacle: { code: 'proxies-not-configured', address: null },
  };
  await open();
  expect(screen.getByRole('alert')).toHaveTextContent('trustedProxies');
  expect(toggle()).toBeDisabled();
});

it('can be turned off while something is in the way', async () => {
  settings = {
    ...base,
    enabled: true,
    ranges: [office],
    suspended: true,
    obstacle: { code: 'hidden-address', address: '192.0.2.7' },
  };
  await open();
  expect(screen.getByText(/The server configuration turns/)).toBeVisible();
  expect(toggle()).toBeEnabled();
});

it('keeps a draft from replacing a newer change', async () => {
  await open();
  click('Add your address');
  settings = { ...base, version: 4, ranges: [office] };
  executeMutation.mockResolvedValue({
    success: false,
    error: { code: 'api_error', message: 'This setting changed.' },
  });
  click('Review change');
  await screen.findByLabelText('Your current password');
  type('Your current password', 'secret');
  click('Save');
  expect(await screen.findByText(/Discard your changes/)).toBeVisible();
  expect(screen.getByDisplayValue(office.cidr)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Review change' })).toBeDisabled();
});

it('tells a person with Google only where to confirm on a desktop', async () => {
  settings = { ...base, verification: { password: false, google: true } };
  context.app.type = 'desktop';
  try {
    await open();
    click('Add your address');
    click('Review change');
    expect(
      await screen.findByText(/Open this page in a browser/)
    ).toBeVisible();
  } finally {
    context.app.type = 'web';
  }
});

it.each([
  ['10.0.0.1', true],
  ['172.20.0.1', true],
  ['fd00::1', true],
  ['172.32.0.1', false],
  ['2001:db8::1', false],
])('warns about a private address: %s', async (address, warns) => {
  settings = { ...base, address };
  await open(address);
  expect(screen.queryByText(/This is a private address/) !== null).toBe(warns);
});

it('shows refused people their address and nothing about the list', async () => {
  const servers = createCollection(
    localOnlyCollectionOptions({
      getKey: (item: { domain: string; state: unknown }) => item.domain,
      initialData: [{ domain: 'trial', state: { isAvailable: false } }],
    })
  );
  fixture.servers = servers;
  render(<ServerRefusal domain="trial" />);
  expect(screen.queryByRole('alert')).toBeNull();
  act(() => {
    servers.update('trial', (item) => {
      item.state = { isAvailable: false, refused: { address: '192.0.2.7' } };
    });
  });
  expect(await screen.findByRole('alert')).toHaveTextContent('192.0.2.7');
  act(() => {
    servers.update('trial', (item) => {
      item.state = { isAvailable: true, refused: null };
    });
  });
  expect(screen.queryByRole('alert')).toBeNull();
});
