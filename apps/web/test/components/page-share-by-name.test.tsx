// Added in the Tsuzunowa fork.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';

import type {
  GroupManageMutationInput,
  PageShareMutationInput,
} from '@colanode/client/mutations';
import type { WorkspaceRole } from '@colanode/core';
import { PageShareDialog } from '@colanode/ui/components/pages/page-share-dialog';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@colanode/ui/collections', () => ({
  collections: { accounts: new Map() },
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));

const setup = (role: WorkspaceRole, email: string) => {
  const viewers = [{ id: 'reader', name: 'Reader', email, role: 'viewer' }];
  const changes: unknown[] = [];
  window.colanode = {
    executeMutation: async (
      input: PageShareMutationInput | GroupManageMutationInput
    ) => {
      if (input.action === 'list')
        return {
          success: true,
          output: { action: 'list', viewers: [...viewers], invitations: [] },
        };
      changes.push(input);
      return { success: true, output: { action: input.action } };
    },
    executeQuery: async (input: { type: string; exclude?: string[] }) =>
      input.type === 'user.search'
        ? [
            { id: 'reader', name: 'Reader', email: '' },
            { id: 'colleague', name: 'Colleague', email: '' },
          ].filter(({ id }) => !input.exclude?.includes(id))
        : { groups: [], grants: [] },
  } as never;
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false, gcTime: 0 } },
        })
      }
    >
      <WorkspaceContext.Provider
        value={{
          workspaceId: 'ws',
          accountId: 'a',
          userId: 'me',
          role,
          collections: {} as never,
        }}
      >
        <PageShareDialog pageId="page" onClose={() => {}} />
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );
  return changes;
};

it('lets a guest who manages a page choose people by name', async () => {
  Element.prototype.scrollIntoView = vi.fn();
  const user = userEvent.setup();
  const changes = setup('guest', '');
  expect(await screen.findByText('Reader')).toBeInTheDocument();
  await user.selectOptions(
    screen.getByRole('combobox', { name: 'Page access' }),
    'editor'
  );
  await user.click(screen.getByText('Add collaborators'));
  await user.click(await screen.findByText('Colleague'));
  await user.keyboard('{Escape}');
  await user.click(screen.getByRole('button', { name: 'Add' }));
  await vi.waitFor(() =>
    expect(changes).toMatchObject([
      {
        action: 'set',
        viewerId: 'colleague',
        enabled: true,
        includeEverything: true,
      },
      { action: 'set', viewerId: 'colleague', enabled: true, role: 'editor' },
    ])
  );
  await vi.waitFor(() =>
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled()
  );
});

it.each(['owner', 'admin', 'collaborator'] as const)(
  'keeps sharing by email for the %s',
  async (role) => {
    setup(role, 'reader@example.test');
    expect(await screen.findByText('reader@example.test')).toBeInTheDocument();
    expect(screen.queryByText('Add collaborators')).toBeNull();
    expect(screen.queryByLabelText('Invitee email')).toBeNull();
    expect(screen.getByLabelText('Name or email')).toBeInTheDocument();
    expect(
      screen.getByText(/^Search for people by name or email\. Access/)
    ).toBeInTheDocument();
  }
);
