import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { AccessMonitorQueryInput } from '@colanode/client/queries';
import type {
  AccessHistoryEntry,
  AccessItemReport,
  AccessPerson,
} from '@colanode/core';
import { AccessMonitor } from '@colanode/ui/components/accounts/access-monitor';

const person: AccessPerson = {
  userId: 'u',
  accountId: 'a',
  name: 'Aki',
  email: 'aki@example.com',
  role: 'collaborator',
  canEnter: true,
  suspended: false,
  canCreateSpaces: false,
  lastActiveAt: null,
};
const space = { id: 'space', type: 'space', name: 'Plans' } as const;
const chat = { id: 'chat', type: 'chat', name: 'Aki and Mio' } as const;

const changed = (
  id: string,
  kind: AccessHistoryEntry['kind'],
  before: string,
  after: string
): AccessHistoryEntry => ({
  id,
  occurredAt: '2026-01-02T03:04:05.000Z',
  workspace: null,
  actor: {
    type: 'unknown',
    accountId: null,
    name: null,
    keyId: null,
    keyName: null,
    source: null,
  },
  kind,
  action: 'changed',
  subject: { type: 'user', id: 'u', name: 'Aki', email: null },
  target: kind === 'space_access' ? space : null,
  before: { role: before },
  after: { role: after },
  reason: null,
});

const show = () => {
  const executeQuery = vi.fn(async (input: AccessMonitorQueryInput) => {
    switch (input.operation) {
      case 'people':
        return { operation: 'people', people: [person] };
      case 'items':
        return { operation: 'items', items: [space, chat] };
      case 'item': {
        const role = input.nodeId === 'chat' ? 'admin' : 'collaborator';
        const report: AccessItemReport = {
          item: input.nodeId === 'chat' ? chat : space,
          canBecomeAdmin: false,
          people: [{ person, role, reasons: [{ via: 'direct', role }] }],
        };
        return { operation: 'item', report };
      }
      case 'history':
        return {
          operation: 'history',
          page: {
            entries: [
              changed('1', 'workspace_role', 'collaborator', 'admin'),
              changed('2', 'space_access', 'collaborator', 'admin'),
              changed('3', 'space_access', 'viewer', 'later-role'),
            ],
            nextBefore: null,
            recordedSince: '2026-01-01T00:00:00.000Z',
            retentionDays: 400,
          },
        };
      default:
        return new Promise(() => {});
    }
  });
  window.colanode = {
    executeQuery,
    executeQueryAndSubscribe: executeQuery,
    unsubscribeQuery: vi.fn(),
  } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AccessMonitor accountId="account" workspaceId="workspace" />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'Review access' }));
};
const openTab = async (name: string) => {
  const tab = await screen.findByRole('tab', { name });
  fireEvent.mouseDown(tab);
  fireEvent.click(tab);
};
const openItem = async (index: number) => {
  await openTab('Spaces and pages');
  const buttons = await screen.findAllByRole('button', {
    name: 'Who can open it',
  });
  fireEvent.click(buttons[index]!);
  await screen.findByText('Aki');
};

it('names the workspace role of each person', async () => {
  show();
  await openTab('People');
  expect(await screen.findByText('Member')).toBeInTheDocument();
});

it('names the workspace role and the space role of one person apart', async () => {
  show();
  await openItem(0);
  screen.getByText('Member');
  screen.getByText('Contributor');
  screen.getByText('Added directly as Contributor');
});

it('does not call the people in a chat Space admins', async () => {
  show();
  await openItem(1);
  screen.getByText('Admin');
  screen.getByText('Added directly as Admin');
});

it('names both kinds of role in the history, and shows an unknown one', async () => {
  show();
  await openTab('History');
  await screen.findByText('Member → Admin');
  screen.getByText('Contributor → Space admin');
  screen.getByText('Viewer → later-role');
});
