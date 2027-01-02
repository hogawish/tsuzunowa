import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AppShell } from '@colanode/ui/components/app/app-shell';

const state = vi.hoisted(() => ({
  accounts: [] as { id: string; token: string }[],
  workspaces: [] as {
    userId: string;
    id: string;
    name: string;
    accountId: string;
    localAvailable: boolean;
  }[],
}));

vi.mock('@colanode/ui/hooks/use-signed-in-accounts', () => ({
  useSignedInAccounts: () => state.accounts,
}));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => ['u1', () => {}],
}));
vi.mock('@colanode/ui/contexts/radar', () => ({
  useRadar: () => ({
    getWorkspaceState: (userId: string) => ({
      state: { hasUnread: userId === 'u1', unreadCount: 3 },
    }),
  }),
}));
vi.mock('@colanode/ui/collections', () => ({ collections: {} }));
vi.mock('@tanstack/react-db', () => ({
  useLiveQuery: () => ({ data: state.workspaces }),
}));

const setWorkspaces = vi.fn();
const navigate = vi.fn();
let open: ((to: string) => void) | undefined;

const show = (capability: unknown) => {
  window.colanode = { executeQuery: async () => capability } as never;
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <AppShell router={{ navigate } as never} />
    </QueryClientProvider>
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  state.accounts = [{ id: 'a', token: 't' }];
  state.workspaces = [
    { userId: 'u1', id: 'w1', name: 'Plans', localAvailable: true },
    { userId: 'u2', id: 'w2', name: 'Gone', localAvailable: false },
  ].map((workspace) => ({ ...workspace, accountId: 'a' }));
  window.tsuzunowaShell = {
    openList: () => {},
    hasButton: () => () => {},
    setWorkspaces,
    onOpen: (call) => {
      open = call;
      return () => (open = undefined);
    },
  };
});
afterEach(() => {
  delete window.tsuzunowaShell;
});

const plans = {
  userId: 'u1',
  id: 'w1',
  name: 'Plans',
  hasUnread: true,
  unread: 3,
};

it('says which workspaces there are, and whether one can be created', async () => {
  show({ createWorkspace: true });
  await waitFor(() =>
    expect(setWorkspaces).toHaveBeenLastCalledWith([plans], true, 'u1')
  );
});

it('does not offer to create one to those who may not', async () => {
  show({
    createWorkspace: false,
    requestWorkspace: true,
    personalWorkspace: { used: 1, limit: 1 },
  });
  await waitFor(() => expect(setWorkspaces).toHaveBeenCalled());
  await new Promise((done) => setTimeout(done, 50));
  for (const [, canCreate] of setWorkspaces.mock.calls)
    expect(canCreate).toBe(false);
});

it('says nothing of a person who is not signed in', () => {
  state.accounts = [];
  show(false);
  expect(setWorkspaces.mock.calls).toEqual([[null, false, null]]);
});

it('tells a person without a workspace from one who is not signed in', async () => {
  state.workspaces = [];
  show(false);
  await waitFor(() =>
    expect(setWorkspaces).toHaveBeenLastCalledWith([], false, 'u1')
  );
});

it('goes where a person chose in the list, until it is gone', () => {
  const { unmount } = show(true);
  open!('/workspace/u1');
  expect(navigate).toHaveBeenCalledWith({ href: '/workspace/u1' });
  unmount();
  expect(open).toBeUndefined();
});

it('does nothing in a browser', () => {
  delete window.tsuzunowaShell;
  show(true);
  expect(setWorkspaces).not.toHaveBeenCalled();
  expect(open).toBeUndefined();
});
