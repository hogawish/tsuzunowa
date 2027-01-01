import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { ReauthenticateAccount } from '@colanode/ui/components/auth/reauthenticate-account';

const navigate = vi.fn();
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));

const open = (executeQuery: () => Promise<unknown>) => {
  const executeMutation = vi
    .fn()
    .mockResolvedValue({ success: true, output: { success: true } });
  window.colanode = { executeMutation, executeQuery } as never;
  window.eventBus = { subscribe: vi.fn(), unsubscribe: vi.fn() } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ReauthenticateAccount
        accountId="test-account"
        email="test@example.invalid"
        server="server.example"
      />
    </QueryClientProvider>
  );
  fireEvent.click(
    screen.getByRole('button', { name: /Remove this device's data/ })
  );
  return executeMutation;
};

it('shows what would be lost and removes nothing until confirmed', async () => {
  const executeMutation = open(async () => ({ edits: 2, files: 1 }));

  expect(
    await screen.findByText(
      'Not yet on the server: 2 edits and 1 file. They will be lost.'
    )
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(executeMutation).not.toHaveBeenCalled();
});

it('removes the account and goes to the login screen', async () => {
  const executeMutation = open(async () => null);

  expect(
    await screen.findByText(/Could not check for unsent edits/)
  ).toBeInTheDocument();
  fireEvent.click(
    screen.getByRole('button', { name: 'Delete and sign in again' })
  );
  await vi.waitFor(() =>
    expect(navigate).toHaveBeenCalledWith({
      to: '/auth/login',
      replace: true,
    })
  );
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
    type: 'account.logout',
    accountId: 'test-account',
    requireSignedOut: true,
  });
});
