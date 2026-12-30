import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { AccountStatus } from '@colanode/core';
import { AccountSuspensions } from '@colanode/ui/components/accounts/account-suspensions';

const account = {
  id: 'a',
  name: 'Aki',
  email: 'aki@example.com',
  avatar: null,
  status: AccountStatus.Active,
  suspendedAt: null,
  suspendedBy: null,
  isSelf: false,
  isOperator: false,
  onlyOwnerOf: [] as { id: string; name: string }[],
  onlyAdminOfSpaces: 0,
};

const show = (items: (typeof account | object)[]) => {
  const executeMutation = vi
    .fn()
    .mockResolvedValue({ success: true, output: { success: true } });
  const executeQuery = vi.fn().mockResolvedValue({
    items: items.map((item) => ({ ...account, ...item })),
    suspendedCount: 1,
    nextCursor: null,
  });
  window.colanode = {
    executeMutation,
    executeQuery,
    executeQueryAndSubscribe: executeQuery,
    unsubscribeQuery: vi.fn(),
  } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AccountSuspensions accountId="operator" />
    </QueryClientProvider>
  );
  return executeMutation;
};

it('suspends an account only after it is confirmed', async () => {
  const executeMutation = show([{}]);
  fireEvent.click(await screen.findByLabelText('Suspend Aki'));
  await screen.findByText('Suspend Aki?');
  fireEvent.click(screen.getByText('Cancel'));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(executeMutation).not.toHaveBeenCalled();

  fireEvent.click(screen.getByLabelText('Suspend Aki'));
  await screen.findByText('Suspend Aki?');
  fireEvent.click(screen.getByRole('button', { name: 'Suspend' }));
  await screen.findByText('Aki is suspended.');
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
    type: 'account.suspension',
    operatorAccountId: 'operator',
    targetAccountId: 'a',
    action: 'suspend',
  });
});

it('names the workspaces that would have no other owner', async () => {
  const executeMutation = show([
    { onlyOwnerOf: [{ id: 'w', name: 'Studio' }] },
  ]);
  fireEvent.click(await screen.findByLabelText('Suspend Aki'));
  await screen.findByText('Studio');
  fireEvent.click(screen.getByText('Suspend anyway'));
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: 'suspend', confirmOnlyOwner: true })
    )
  );
});

it('says how many spaces would have no other active admin and still suspends', async () => {
  const executeMutation = show([
    { onlyAdminOfSpaces: 2 },
    { id: 'b', name: 'Mio' },
  ]);
  fireEvent.click(await screen.findByLabelText('Suspend Mio'));
  await screen.findByText('Suspend Mio?');
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByText('Cancel'));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

  fireEvent.click(screen.getByLabelText('Suspend Aki'));
  await screen.findByText('Suspend Aki?');
  expect(screen.getByRole('alert').textContent).toContain(
    'No one else is an active Space admin of 2 spaces'
  );
  fireEvent.click(screen.getByRole('button', { name: 'Suspend' }));
  await screen.findByText('Aki is suspended.');
  expect(executeMutation).toHaveBeenCalledOnce();
});

it('resumes a suspended account and offers no button for your own', async () => {
  const executeMutation = show([
    {
      status: AccountStatus.Suspended,
      suspendedAt: '2026-01-02T03:04:05.000Z',
      suspendedBy: 'Mio',
    },
    { id: 'b', name: 'Me', isSelf: true },
  ]);
  await screen.findByText(/^Suspended on .* by Mio$/);
  expect(screen.queryByLabelText('Suspend Me')).toBeNull();
  fireEvent.click(screen.getByLabelText('Resume Aki'));
  await screen.findByText('Aki can sign in again.');
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ targetAccountId: 'a', action: 'resume' })
  );
});
