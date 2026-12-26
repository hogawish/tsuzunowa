import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { AccessMonitorQueryInput } from '@colanode/client/queries';
import type {
  AccessHistoryEntry,
  AccessItem,
  SpaceAdminRecord,
} from '@colanode/core';
import { AccessMonitor } from '@colanode/ui/components/accounts/access-monitor';
import { SpaceAdminRecords } from '@colanode/ui/components/spaces/space-admin-records';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

const hidden: AccessItem = {
  id: 'hidden-space',
  type: 'space',
  name: null,
  hidden: true,
};
const entry = (reason: AccessHistoryEntry['reason']): AccessHistoryEntry => ({
  id: reason?.text ?? 'withheld',
  occurredAt: '2026-01-02T03:04:05.000Z',
  workspace: null,
  actor: {
    type: 'account',
    accountId: 'o',
    name: 'Olive',
    keyId: null,
    keyName: null,
    source: null,
  },
  kind: 'space_access',
  action: 'added',
  subject: { type: 'user', id: 'u', name: 'Olive', email: null },
  target: hidden,
  before: null,
  after: { role: 'admin' },
  reason,
});

const show = async (canBecomeAdmin: boolean, refusal?: string) => {
  let done = false;
  const executeMutation = vi.fn(async () => {
    if (refusal)
      return { success: false, error: { code: 'api_error', message: refusal } };
    done = true;
    return { success: true, output: { success: true } };
  });
  const executeQuery = vi.fn(async (input: AccessMonitorQueryInput) => {
    const item = done ? { ...hidden, hidden: false, name: 'Plans' } : hidden;
    switch (input.operation) {
      case 'items':
        return { operation: 'items', items: [item] };
      case 'item':
        return {
          operation: 'item',
          report: { item, canBecomeAdmin: canBecomeAdmin && !done, people: [] },
        };
      case 'history':
        return {
          operation: 'history',
          page: {
            entries: [entry({ text: 'A told reason' }), entry({ text: null })],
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
    executeMutation,
    executeQuery,
    executeQueryAndSubscribe: executeQuery,
    unsubscribeQuery: vi.fn(),
  } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AccessMonitor accountId="olive" workspaceId="alpha" />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'Review access' }));
  return executeMutation;
};
const openTab = async (name: string) => {
  const tab = await screen.findByRole('tab', { name });
  fireEvent.mouseDown(tab);
  fireEvent.click(tab);
};
const openSpace = async () => {
  await openTab('Spaces and pages');
  fireEvent.click(
    await screen.findByRole('button', { name: 'Who can open it' })
  );
};

it('asks an owner for a reason, then shows the name', async () => {
  const executeMutation = await show(true);
  await openSpace();
  fireEvent.click(
    await screen.findByRole('button', { name: 'Become an administrator' })
  );
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('hidden-space');
  expect(dialog).toHaveTextContent(
    'Administrators of this space can see who did it, when, and the reason'
  );
  const confirm = screen.getByRole('button', {
    name: 'Become an administrator',
  });
  expect(confirm).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Reason'), {
    target: { value: '   ' },
  });
  expect(confirm).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Reason'), {
    target: { value: ' Its administrator left ' },
  });
  fireEvent.click(confirm);
  await screen.findByText('Plans');
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
    type: 'space.admin.become',
    accountId: 'olive',
    workspaceId: 'alpha',
    spaceId: 'hidden-space',
    reason: 'Its administrator left',
  });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(
    screen.queryByRole('button', { name: 'Become an administrator' })
  ).toBeNull();
});

it('keeps the reason when the server refuses', async () => {
  await show(true, 'Only a workspace owner can do this.');
  await openSpace();
  fireEvent.click(
    await screen.findByRole('button', { name: 'Become an administrator' })
  );
  fireEvent.change(await screen.findByLabelText('Reason'), {
    target: { value: 'Why' },
  });
  fireEvent.click(
    screen.getByRole('button', { name: 'Become an administrator' })
  );
  await screen.findByText('Only a workspace owner can do this.');
  expect(screen.getByLabelText('Reason')).toHaveValue('Why');
});

it('offers nothing when the server says that they may not', async () => {
  await show(false);
  await openSpace();
  await screen.findByText('No one can open this.');
  expect(
    screen.queryByRole('button', { name: 'Become an administrator' })
  ).toBeNull();
});

it('shows a reason in the history, or only that there is one', async () => {
  await show(false);
  await openTab('History');
  await screen.findByText('Reason: A told reason');
  screen.getByText('Reason given');
});

const showRecords = (records: SpaceAdminRecord[] | null) => {
  const executeQuery = vi.fn().mockResolvedValue(records);
  window.colanode = {
    executeQuery,
    executeQueryAndSubscribe: executeQuery,
    unsubscribeQuery: vi.fn(),
  } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider value={{ userId: 'mia' } as never}>
        <SpaceAdminRecords spaceId="space" />
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );
  return executeQuery;
};

it('tells administrators of a space who joined them, why, and what followed', async () => {
  const record = {
    occurredAt: '2026-01-02T03:04:05.000Z',
    person: 'Olive',
    changedBy: 'Olive',
    before: null,
    after: 'admin',
    reason: null,
  };
  showRecords([
    { ...record, id: '3', before: 'viewer', after: null },
    { ...record, id: '2', before: 'admin', after: 'viewer', changedBy: 'Mia' },
    { ...record, id: '1', reason: 'Its administrator left' },
  ]);
  await screen.findByText('Olive became an administrator');
  screen.getByText('Reason: Its administrator left');
  screen.getByText('Olive is now viewer, changed by Mia');
  screen.getByText('Olive no longer has direct access');
});

it('stays silent when no owner ever joined', async () => {
  const executeQuery = showRecords([]);
  await waitFor(() => expect(executeQuery).toHaveBeenCalled());
  expect(screen.queryByText('Owners who became administrators')).toBeNull();
});
