import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { eventBus } from '@colanode/client/lib';
import type { Account, Workspace } from '@colanode/client/types';
import { collections } from '@colanode/ui/collections';
import { AppShell } from '@colanode/ui/components/app/app-shell';

vi.mock('@colanode/ui/contexts/radar', () => ({
  useRadar: () => ({
    getWorkspaceState: () => ({ state: { hasUnread: false, unreadCount: 0 } }),
  }),
}));

const account = (id: string) =>
  ({ id, token: `token-${id}`, localAvailable: true }) as Account;
const workspace = (accountId: string) =>
  ({
    userId: `user-${accountId}`,
    workspaceId: `workspace-${accountId}`,
    accountId,
    name: `Plans of ${accountId}`,
    localAvailable: true,
  }) as Workspace;

const setWorkspaces = vi.fn();
const shown = () =>
  (setWorkspaces.mock.lastCall?.[0] as { name: string }[] | null)?.map(
    ({ name }) => name
  );
// What the client says when a session ends and when it is renewed. The
// workspaces stay on the device meanwhile.
const setToken = (id: string, token: string) =>
  act(async () =>
    eventBus.publish({
      type: 'account.updated',
      account: { ...account(id), token },
    })
  );

beforeEach(async () => {
  setWorkspaces.mockClear();
  const lists: Record<string, unknown[]> = {
    'account.list': [account('a'), account('b')],
    'workspace.list': [workspace('a'), workspace('b')],
    'metadata.list': [],
  };
  window.eventBus = eventBus;
  window.colanode = {
    executeQuery: async ({ type }: { type: string }) => lists[type] ?? false,
  } as never;
  window.tsuzunowaShell = {
    openList: () => {},
    hasButton: () => () => {},
    setWorkspaces,
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AppShell router={{} as never} />
    </QueryClientProvider>
  );
  await waitFor(() => expect(shown()).toEqual(['Plans of a', 'Plans of b']));
});
afterEach(async () => {
  cleanup();
  delete window.tsuzunowaShell;
  await Promise.all([
    collections.accounts.cleanup(),
    collections.workspaces.cleanup(),
    collections.metadata.cleanup(),
  ]);
});

it.each([
  ['a', 'b'],
  ['b', 'a'],
])(
  'leaves out the workspaces of %s while only that session is over',
  async (ended, other) => {
    await setToken(ended, '');
    await waitFor(() => expect(shown()).toEqual([`Plans of ${other}`]));
    expect(collections.workspaces.has(`user-${ended}`)).toBe(true);

    await setToken(ended, 'renewed');
    await waitFor(() => expect(shown()).toEqual(['Plans of a', 'Plans of b']));
  }
);
