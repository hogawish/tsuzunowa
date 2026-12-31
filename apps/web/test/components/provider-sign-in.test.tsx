import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Server } from '@colanode/client/types';
import type { SignInProviderOverview } from '@colanode/core';
import { SignInProviderRequests } from '@colanode/ui/components/accounts/sign-in-provider-requests';
import { SignInProviderSettings } from '@colanode/ui/components/accounts/sign-in-provider-settings';
import { Login } from '@colanode/ui/components/auth/login';
import { OperatorLink } from '@colanode/ui/components/auth/operator-link';
import { AppContext } from '@colanode/ui/contexts/app';
import { AuthContext } from '@colanode/ui/contexts/auth';
import { returnFromProvider } from '@colanode/ui/lib/provider-sign-in';

const navigate = vi.fn();
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));

const TICKET = 't'.repeat(43);
const startUrl = 'https://server.example/client/v1/auth/provider/start';
const provider = {
  name: 'Example ID',
  startUrl,
  webOrigin: window.location.origin,
  otherWays: true,
};
const success = {
  type: 'success',
  account: { id: 'account' },
  workspaces: [{ user: { id: 'user' } }],
};

let executeMutation: ReturnType<typeof vi.fn>;
let popup: { location: { replace: ReturnType<typeof vi.fn> } } & Record<
  string,
  unknown
>;

beforeEach(() => {
  navigate.mockReset();
  executeMutation = vi
    .fn()
    .mockResolvedValue({ success: true, output: success });
  popup = { location: { replace: vi.fn() }, close: vi.fn(), opener: window };
  vi.spyOn(window, 'open').mockReturnValue(popup as never);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const renderLogin = (signInProvider?: typeof provider) => {
  window.colanode = { executeMutation } as never;
  const server = {
    domain: 'server.example',
    attributes: { signInProvider },
  } as Server;
  render(
    <AppContext.Provider value={{ type: 'web' } as never}>
      <AuthContext.Provider value={{ server }}>
        <Login />
      </AuthContext.Provider>
    </AppContext.Provider>
  );
};

const sentTo = async () => {
  await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
  return new URL(String(popup.location.replace.mock.calls[0]![0]));
};

const answer = (values: Record<string, string>) => {
  const channel = new BroadcastChannel('tsuzunowa-sign-in');
  channel.postMessage(values);
  channel.close();
};

const button = () =>
  screen.getByRole('button', { name: 'Continue with Example ID' });

it('shows nothing new on a server without a provider', () => {
  renderLogin();
  expect(screen.queryByText(/Continue with/)).not.toBeInTheDocument();
  expect(screen.getByLabelText(/password/i)).toBeInTheDocument();
});

it('shows only the provider where everybody has to use it', () => {
  renderLogin({ ...provider, otherWays: false });
  expect(button()).toBeInTheDocument();
  expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/Register/)).not.toBeInTheDocument();
});

it('points to the address the provider sends people back to', () => {
  renderLogin({ ...provider, webOrigin: 'https://app.example' });
  expect(
    screen.getByRole('link', { name: 'https://app.example' })
  ).toBeInTheDocument();
});

it('signs in with the answer to its own request only', async () => {
  renderLogin(provider);
  fireEvent.click(button());
  const url = await sentTo();
  const challenge = url.searchParams.get('challenge')!;
  expect(url.origin + url.pathname).toBe(startUrl);
  expect(url.searchParams.get('purpose')).toBe('sign-in');
  expect(popup.opener).toBeNull();

  answer({ ticket: 'x'.repeat(43), for: 'another tab' });
  answer({ ticket: TICKET, for: challenge });
  await vi.waitFor(() => expect(navigate).toHaveBeenCalled());
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
    type: 'provider.login',
    server: 'server.example',
    accountId: undefined,
    proof: { type: 'ticket', ticket: TICKET, verifier: expect.any(String) },
  });
});

it('asks the owner of an earlier account to confirm once', async () => {
  executeMutation.mockResolvedValueOnce({
    success: true,
    output: { type: 'link', link: 'l'.repeat(43), email: 'me@example.invalid' },
  });
  renderLogin(provider);
  fireEvent.click(button());
  const challenge = (await sentTo()).searchParams.get('challenge')!;
  answer({ ticket: TICKET, for: challenge });
  const password = await screen.findByLabelText(
    'The password you have used here'
  );
  fireEvent.change(password, { target: { value: 'example-password' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await vi.waitFor(() => expect(navigate).toHaveBeenCalled());
  expect(executeMutation).toHaveBeenLastCalledWith(
    expect.objectContaining({
      proof: {
        type: 'link',
        link: 'l'.repeat(43),
        currentPassword: 'example-password',
      },
    })
  );
});

it('says what went wrong, and can be cancelled', async () => {
  renderLogin(provider);
  fireEvent.click(button());
  const challenge = (await sentTo()).searchParams.get('challenge')!;
  answer({ problem: 'two-step', for: challenge });
  expect(await screen.findByText(/second step/)).toBeInTheDocument();

  fireEvent.click(button());
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  await vi.waitFor(() => expect(button()).toBeEnabled());
  expect(executeMutation).not.toHaveBeenCalled();
});

it('says so when the browser opens no window', async () => {
  vi.mocked(window.open).mockReturnValue(null);
  renderLogin(provider);
  fireEvent.click(button());
  expect(
    await screen.findByText(/did not open the window/)
  ).toBeInTheDocument();
});

it('passes the answer on without starting the app, and clears the address', async () => {
  expect(returnFromProvider()).toBe(false);
  const heard = new Promise((resolve) => {
    const channel = new BroadcastChannel('tsuzunowa-sign-in');
    channel.onmessage = ({ data }) => {
      channel.close();
      resolve(data);
    };
  });
  const close = vi.spyOn(window, 'close').mockReturnValue();
  window.history.replaceState(
    null,
    '',
    `/auth/provider#ticket=${TICKET}&for=challenge`
  );
  expect(returnFromProvider()).toBe(true);
  expect(await heard).toEqual({ ticket: TICKET, for: 'challenge' });
  expect(close).toHaveBeenCalled();
  expect(window.location.hash).toBe('');
  expect(document.body.textContent).not.toContain(TICKET);
  window.history.replaceState(null, '', '/');
});

const overview: SignInProviderOverview = {
  version: 0,
  active: null,
  secretSetAt: null,
  callbackUrl: 'https://server.example/client/v1/auth/provider/callback',
  startUrl,
  webOrigin: window.location.origin,
  obstacle: null,
  linkedPeople: 0,
  selfLinked: false,
  verification: { password: true, google: false },
  requests: [],
  history: [],
};

const renderSettings = (data: SignInProviderOverview) => {
  const executeQuery = vi.fn(async ({ type }: { type: string }) =>
    type === 'sign-in-provider.preview'
      ? { people: 3, notLinked: 2, sessions: 1, keys: 0 }
      : data
  );
  window.colanode = { executeMutation, executeQuery } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AppContext.Provider value={{ type: 'web' } as never}>
        <SignInProviderSettings accountId="account" />
      </AppContext.Provider>
    </QueryClientProvider>
  );
};

const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

const confirmWithPassword = async (label: string) => {
  fireEvent.change(await screen.findByLabelText('Your current password'), {
    target: { value: 'example-password' },
  });
  fireEvent.click(screen.getByRole('button', { name: label }));
};

it('connects a provider once the operator got in with it', async () => {
  renderSettings(overview);
  expect(await screen.findByText('Not connected')).toBeInTheDocument();
  fireEvent.click(await screen.findByRole('button', { name: 'Connect' }));
  expect(screen.getByText(overview.callbackUrl)).toBeInTheDocument();
  type('Name on the sign-in button', 'Example ID');
  type('Issuer', 'https://id.example/realm');
  type('Client ID', 'client');
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  expect(screen.getByText('Enter the client secret.')).toBeInTheDocument();
  type('Client secret', 'example-secret');
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await confirmWithPassword('Confirm');
  fireEvent.click(
    await screen.findByRole('button', { name: 'Sign in with Example ID' })
  );

  const url = await sentTo();
  const challenge = url.searchParams.get('challenge')!;
  expect(url.searchParams.get('purpose')).toBe('activate');
  expect(executeMutation.mock.calls[0]![0].change).toEqual({
    action: 'draft',
    settings: {
      name: 'Example ID',
      issuer: 'https://id.example/realm',
      clientId: 'client',
      emailDomains: [],
      emailTrust: 'verified-claim',
      confirmation: 'fresh-sign-in',
      twoStepMark: null,
      required: 'optional',
      signInAgainAfterDays: 7,
    },
    clientSecret: 'example-secret',
    expectedVersion: 0,
    challenge,
    currentPassword: 'example-password',
  });
  answer({ ticket: TICKET, for: challenge });
  await vi.waitFor(() => expect(executeMutation).toHaveBeenCalledTimes(2));
  expect(executeMutation.mock.calls[1]![0].change).toEqual({
    action: 'activate',
    ticket: TICKET,
    verifier: expect.any(String),
  });
});

it('goes no further when the server refuses the settings', async () => {
  executeMutation.mockResolvedValue({
    success: false,
    error: { code: 'api_error', message: 'Enter another address.' },
  });
  renderSettings(overview);
  fireEvent.click(await screen.findByRole('button', { name: 'Connect' }));
  type('Name on the sign-in button', 'Example ID');
  type('Issuer', 'https://id.example');
  type('Client ID', 'client');
  type('Client secret', 'example-secret');
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await confirmWithPassword('Confirm');
  fireEvent.click(
    await screen.findByRole('button', { name: 'Sign in with Example ID' })
  );
  expect(await screen.findByText('Enter another address.')).toBeInTheDocument();
  expect(popup.close).toHaveBeenCalled();
  expect(popup.location.replace).not.toHaveBeenCalled();
  // The password was used up, so it is asked for again.
  expect(screen.getByLabelText('Your current password')).toBeInTheDocument();
});

it('shows whom a requirement concerns before it is saved', async () => {
  renderSettings({
    ...overview,
    version: 4,
    active: {
      name: 'Example ID',
      issuer: 'https://id.example',
      clientId: 'client',
      emailDomains: ['example.com'],
      emailTrust: 'verified-claim',
      confirmation: 'fresh-sign-in',
      twoStepMark: null,
      required: 'optional',
      signInAgainAfterDays: 7,
    },
  });
  fireEvent.click(
    await screen.findByRole('button', { name: 'Who has to use it' })
  );
  fireEvent.click(screen.getByLabelText('Everybody has to use it'));
  expect(
    await screen.findByText('2 of them have not used it yet.')
  ).toBeInTheDocument();
  type('Days until they sign in again', '0');
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  type('Days until they sign in again', '30');
  await confirmWithPassword('Save');
  await vi.waitFor(() => expect(executeMutation).toHaveBeenCalled());
  expect(executeMutation.mock.calls[0]![0].change).toEqual({
    action: 'policy',
    expectedVersion: 4,
    name: 'Example ID',
    required: 'everyone',
    signInAgainAfterDays: 30,
    currentPassword: 'example-password',
  });
});

it('lets people ask the administrator instead of confirming', async () => {
  executeMutation.mockResolvedValueOnce({
    success: true,
    output: { type: 'link', link: 'l'.repeat(43), email: 'me@example.invalid' },
  });
  renderLogin(provider);
  fireEvent.click(button());
  const challenge = (await sentTo()).searchParams.get('challenge')!;
  answer({ ticket: TICKET, for: challenge });
  fireEvent.click(
    await screen.findByRole('button', { name: /Ask the administrator/ })
  );
  expect(
    await screen.findByText(/connected your account, sign in again/)
  ).toBeInTheDocument();
  expect(executeMutation).toHaveBeenLastCalledWith({
    type: 'provider.link.ask',
    server: 'server.example',
    link: 'l'.repeat(43),
  });
});

it('says what connecting an account changes before it does so', async () => {
  window.colanode = { executeMutation } as never;
  const account = {
    id: 'account',
    name: 'Someone',
    email: 'someone@example.invalid',
    isLinked: false,
    isConfirmed: false,
    isOperator: false,
  };
  const operator = { ...account, id: 'other', name: 'Boss', isOperator: true };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SignInProviderRequests
        accountId="operator"
        overview={
          {
            verification: 'password',
            active: { name: 'Example ID' },
            requests: [
              {
                id: 'request',
                name: 'Someone',
                email: account.email,
                isTrusted: false,
                requestedAt: new Date().toISOString(),
                accounts: [account, operator],
              },
            ],
          } as unknown as SignInProviderOverview
        }
      />
    </QueryClientProvider>
  );
  expect(screen.getByText(/did not confirm this address/)).toBeInTheDocument();
  expect(screen.getByText(/Boss is a server operator/)).toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: /Connect to Boss/ })
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /Connect to Someone/ }));
  expect(screen.getByText(/A password set for it/)).toBeInTheDocument();
  expect(executeMutation).not.toHaveBeenCalled();
});

it('asks where the server is before it uses the link of an operator', async () => {
  window.colanode = { executeMutation } as never;
  window.location.hash = `#token=${'k'.repeat(43)}`;
  vi.spyOn(window, 'fetch').mockRejectedValue(new Error('not here'));
  render(<OperatorLink />);
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  const address = await screen.findByLabelText('Server URL');
  fireEvent.change(address, {
    target: { value: 'https://api.example/config' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('no server');
  // The link works once, so it is not spent on this.
  expect(executeMutation).not.toHaveBeenCalled();
  window.location.hash = '';
});
