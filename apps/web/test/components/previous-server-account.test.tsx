import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { Server } from '@colanode/client/types';
import { PreviousServerAccount } from '@colanode/ui/components/auth/previous-server-account';
import { AppContext } from '@colanode/ui/contexts/app';

const navigate = vi.fn();
const live = vi.hoisted(() => ({ data: [] as unknown }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));
vi.mock('@tanstack/react-db', async (original) => ({
  ...(await original<object>()),
  useLiveQuery: () => live,
}));
vi.mock('@colanode/ui/collections', () => ({ collections: {} }));
vi.mock('@colanode/ui/routes/utils', () => ({
  getAccountWorkspaceUserId: () => 'user-new',
}));

const executeMutation = vi.fn();
const show = (
  unsent: object | null,
  isReplaced = true,
  attributes: Server['attributes'] = {}
) => {
  window.colanode = {
    executeMutation,
    executeQuery: async () => unsent,
  } as never;
  render(
    <AppContext.Provider value={{ type: 'web' } as never}>
      <QueryClientProvider client={new QueryClient()}>
        <PreviousServerAccount
          accountId="account-old"
          email="person@example.invalid"
          server={{ domain: 'server.example', attributes } as Server}
          isReplaced={isReplaced}
        />
      </QueryClientProvider>
    </AppContext.Provider>
  );
};

beforeEach(() => {
  live.data = [];
  executeMutation.mockResolvedValue({
    success: true,
    output: { type: 'success', workspaces: [{ user: { id: 'user-new' } }] },
  });
});
afterEach(() => vi.clearAllMocks());

it('signs in as on a new device, whichever account the server has', async () => {
  show({ edits: 0, files: 0, values: 0 });
  expect(screen.getByText('This server was set up again')).toBeVisible();
  expect(screen.getByLabelText('Email')).toHaveValue('person@example.invalid');
  expect(screen.getByRole('button', { name: /Register/ })).toBeVisible();

  fireEvent.change(screen.getByLabelText('Password'), {
    target: { value: 'convergence' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Login' }));
  await vi.waitFor(() =>
    expect(navigate).toHaveBeenCalledWith({
      to: '/workspace/$userId',
      params: { userId: 'user-new' },
    })
  );
  // With `accountId` only the account from the earlier server would do.
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
    type: 'email.login',
    email: 'person@example.invalid',
    password: 'convergence',
    server: 'server.example',
  });
  expect(screen.queryByText(/Never sent to the server/)).toBeNull();
});

it.each([true, false])(
  'signs in at the organization as on a new device (%s)',
  async (isReplaced) => {
    const popup = {
      location: { replace: vi.fn() },
      close: vi.fn(),
      opener: window,
    };
    vi.spyOn(window, 'open').mockReturnValue(popup as never);
    show(null, isReplaced, {
      signInProvider: {
        name: 'Example ID',
        startUrl: 'https://server.example/client/v1/auth/provider/start',
        webOrigin: window.location.origin,
        otherWays: false,
      },
    });
    expect(screen.queryByLabelText('Password')).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: 'Continue with Example ID' })
    );
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    const url = new URL(String(popup.location.replace.mock.calls[0]![0]));
    const channel = new BroadcastChannel('tsuzunowa-sign-in');
    channel.postMessage({
      ticket: 't'.repeat(43),
      for: url.searchParams.get('challenge'),
    });
    channel.close();

    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({
        to: '/workspace/$userId',
        params: { userId: 'user-new' },
      })
    );
    // With an id only the account from the earlier server would do.
    expect(executeMutation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'provider.login', accountId: undefined })
    );
  }
);

it('does not claim to know when it does not', () => {
  show(null, false);
  expect(screen.queryByText('This server was set up again')).toBeNull();
  expect(screen.getByText(/may have been set up again/)).toBeVisible();
});

it('says what was not sent, and leads on to the account in use', async () => {
  live.data = [{ id: 'account-new', token: 'token' }];
  show({ edits: 2, files: 1, values: 0 });
  expect(
    await screen.findByText(/Never sent to the server: 2 edits, 1 file\./)
  ).toBeVisible();
  expect(screen.queryByLabelText('Password')).toBeNull();
  fireEvent.click(
    screen.getByRole('button', { name: 'Open your current workspace' })
  );
  expect(navigate).toHaveBeenCalledWith({
    to: '/workspace/$userId',
    params: { userId: 'user-new' },
  });
});
