import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, expect, it, vi } from 'vitest';

import type { SpaceCreationMutationInput } from '@colanode/client/mutations';
import type {
  AccessPerson,
  SpaceCreationOutput,
  WorkspaceRole,
} from '@colanode/core';
import { AccessMonitor } from '@colanode/ui/components/accounts/access-monitor';
import { SpaceCreateButton } from '@colanode/ui/components/spaces/space-create-button';
import { WorkspaceSpaceCreationPolicy } from '@colanode/ui/components/workspaces/workspace-space-creation-policy';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= () => {};
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const cara = { userId: 'c', name: 'Cara', email: 'cara@example.com' };
const dan = { userId: 'd', name: 'Dan', email: 'dan@example.com' };
const free = { suspended: false, blockedByServer: false };

const wrap = (children: React.ReactNode, role: WorkspaceRole = 'owner') =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider
        value={{ accountId: 'a', userId: 'u', workspaceId: 'w', role } as never}
      >
        {children}
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );

const showSettings = (
  start: SpaceCreationOutput | null,
  answer?: SpaceCreationOutput | string
) => {
  const executeMutation = vi.fn(async (_input: SpaceCreationMutationInput) =>
    typeof answer === 'string'
      ? { success: false, error: { code: 'api_error', message: answer } }
      : { success: true, output: answer }
  );
  window.colanode = {
    executeQuery: vi.fn(async () => start),
    executeMutation,
  } as never;
  wrap(<WorkspaceSpaceCreationPolicy />);
  return executeMutation;
};

const selected: SpaceCreationOutput = {
  mode: 'selected',
  serverPolicy: 'members',
  people: [],
  candidates: [cara, dan],
};

it('changes who creates spaces and then offers to add people', async () => {
  const mutation = showSettings({ ...selected, mode: 'members' }, selected);
  const all = await screen.findByRole('radio', { name: /All members/ });
  expect(all).toBeChecked();
  expect(screen.queryByText('Add a person')).toBeNull();
  fireEvent.click(screen.getByRole('radio', { name: /people you choose/ }));
  await screen.findByText('Add a person');
  expect(mutation.mock.calls[0]![0].change).toEqual({ mode: 'selected' });
  expect(all).not.toBeChecked();
  expect(screen.getByText(/Nobody yet/)).toBeInTheDocument();
});

it('adds a person found by email', async () => {
  const mutation = showSettings(selected, {
    ...selected,
    people: [{ ...dan, ...free }],
    candidates: [cara],
  });
  fireEvent.click(await screen.findByText('Add a person'));
  fireEvent.change(screen.getByPlaceholderText('Search by name or email'), {
    target: { value: 'dan@' },
  });
  await waitFor(() => expect(screen.queryByText('Cara')).toBeNull());
  fireEvent.click(screen.getByText('Dan'));
  await screen.findByText('Dan was added.');
  expect(mutation.mock.calls[0]![0].change).toEqual({
    personId: 'd',
    allowed: true,
  });
  expect(screen.getByLabelText('Remove Dan')).toBeInTheDocument();
});

it('removes a person', async () => {
  const mutation = showSettings(
    { ...selected, people: [{ ...dan, ...free }] },
    selected
  );
  fireEvent.click(await screen.findByLabelText('Remove Dan'));
  await screen.findByText('Dan can no longer create spaces.');
  expect(mutation.mock.calls[0]![0].change).toEqual({
    personId: 'd',
    allowed: false,
  });
  expect(screen.queryByLabelText('Remove Dan')).toBeNull();
});

it('shows a refusal and keeps what is stored', async () => {
  showSettings(selected, 'This account is suspended.');
  fireEvent.click(await screen.findByRole('radio', { name: /only/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('suspended');
  expect(screen.getByRole('radio', { name: /you choose/ })).toBeChecked();
});

it('explains who still cannot create spaces, and why', async () => {
  showSettings({
    ...selected,
    serverPolicy: 'allowlist',
    people: [
      { ...cara, suspended: true, blockedByServer: false },
      { ...dan, suspended: false, blockedByServer: true },
    ],
  });
  expect(await screen.findByText(/people on its own list/)).toBeVisible();
  expect(screen.getByText(/^Suspended/)).toBeVisible();
  expect(screen.getByText(/this server does not/)).toBeVisible();
});

it('shows nothing to people who may not change it', async () => {
  showSettings(null);
  await waitFor(() => expect(window.colanode.executeQuery).toBeCalled());
  expect(screen.queryByText('Space creation')).toBeNull();
});

it.each([
  ['collaborator', /Ask a workspace owner or admin/],
  ['admin', /Ask the people who run it/],
] as const)('tells a %s whom to ask', async (role, text) => {
  wrap(<SpaceCreateButton allowed={false} denied />, role);
  expect(screen.queryByLabelText('New Space')).toBeNull();
  fireEvent.click(screen.getByLabelText('Who can create spaces'));
  expect(await screen.findByText(text)).toBeInTheDocument();
});

it('shows only the button to those who can, and nothing until it is known', () => {
  const { unmount } = wrap(<SpaceCreateButton allowed denied={false} />);
  expect(screen.getByLabelText('New Space')).toBeInTheDocument();
  expect(screen.queryByLabelText('Who can create spaces')).toBeNull();
  unmount();
  wrap(<SpaceCreateButton allowed={false} denied={false} />);
  expect(screen.queryByRole('button')).toBeNull();
});

it('lists who can create spaces in the access review', async () => {
  const person = (one: typeof cara, canCreateSpaces: boolean) =>
    ({
      ...one,
      role: 'collaborator',
      canEnter: true,
      canCreateSpaces,
    }) as unknown as AccessPerson;
  window.colanode = {
    executeQuery: vi.fn(async (input: { operation: string }) =>
      input.operation === 'people'
        ? {
            operation: 'people',
            people: [person(cara, true), person(dan, false)],
          }
        : { operation: input.operation, items: [], entries: [] }
    ),
  } as never;
  wrap(<AccessMonitor accountId="a" workspaceId="w" />);
  fireEvent.click(screen.getByText('Review access'));
  const tab = await screen.findByRole('tab', { name: 'People' });
  fireEvent.mouseDown(tab);
  fireEvent.click(tab);
  const row = async (name: string) =>
    (await screen.findByText(name)).closest('tr')!;
  expect(await row('Cara')).toHaveTextContent('Yes');
  expect(await row('Dan')).toHaveTextContent('No');
});
