import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';

import type {
  InviteeSearchMutationInput,
  SpaceInvitationInput,
} from '@colanode/client/mutations';
import { PageShareDialog } from '@colanode/ui/components/pages/page-share-dialog';
import { SpaceInvitationDialog } from '@colanode/ui/components/spaces/space-invitation-dialog';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@colanode/ui/collections', () => ({
  collections: {
    accounts: {
      get: () => ({ server: 'https://test-tsuzunowa.example.invalid' }),
    },
  },
}));

it('creates an editor invitation link and keeps the token in the fragment', async () => {
  const executeMutation = vi.fn(
    async (input: SpaceInvitationInput | InviteeSearchMutationInput) => ({
      success: true,
      output:
        input.type === 'invitee.search'
          ? { people: [] }
          : input.action === 'list'
            ? { action: 'list', invitations: [] }
            : { action: 'invite', token: 'synthetic-space-invitation' },
    })
  );
  window.colanode = { executeMutation } as never;

  render(
    <WorkspaceContext.Provider
      value={{ accountId: 'owner', userId: 'admin' } as never}
    >
      <SpaceInvitationDialog spaceId="test-space" onClose={() => {}} />
    </WorkspaceContext.Provider>
  );

  const email = await screen.findByLabelText('Name or email');
  await vi.waitFor(() => expect(email).toBeEnabled());
  fireEvent.change(email, { target: { value: 'guest@example.invalid' } });
  fireEvent.change(screen.getByLabelText('Space access'), {
    target: { value: 'editor' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Invite', exact: true }));
  const link = await screen.findByLabelText<HTMLInputElement>(
    'Invitation link for guest@example.invalid'
  );
  const url = new URL(link.value);
  expect(url.pathname).toBe('/space-invite');
  expect(url.search).toBe('');
  const fragment = new URLSearchParams(url.hash.slice(1));
  expect(fragment.get('server')).toBe('https://test-tsuzunowa.example.invalid');
  expect(fragment.get('token')).toBe('synthetic-space-invitation');
  expect(executeMutation).toHaveBeenCalledWith({
    type: 'space.invitation',
    action: 'invite',
    userId: 'admin',
    spaceId: 'test-space',
    email: 'guest@example.invalid',
    role: 'editor',
  });
});

it('invites everyone picked and keeps only those who failed', async () => {
  const executeMutation = vi.fn(
    async (input: SpaceInvitationInput | InviteeSearchMutationInput) => {
      if (input.type === 'invitee.search')
        return { success: true, output: { people: [] } };
      if (input.action !== 'invite')
        return { success: true, output: { action: 'list', invitations: [] } };
      if (input.email.startsWith('removed'))
        return { success: false, error: { message: 'Not available.' } };
      return {
        success: true,
        output: {
          action: 'invite',
          token: input.email.startsWith('member') ? undefined : input.email,
        },
      };
    }
  );
  window.colanode = { executeMutation } as never;
  const user = userEvent.setup();
  render(
    <WorkspaceContext.Provider
      value={{ accountId: 'owner', userId: 'admin' } as never}
    >
      <SpaceInvitationDialog spaceId="test-space" onClose={() => {}} />
    </WorkspaceContext.Provider>
  );
  const field = await screen.findByLabelText('Name or email');
  await vi.waitFor(() => expect(field).toBeEnabled());
  await user.type(
    field,
    'guest-1@example.com{Enter}removed@example.com{Enter}member@example.com{Enter}guest-2@example.com'
  );
  await user.click(screen.getByRole('button', { name: 'Invite' }));

  // The last address was typed but not confirmed with Enter.
  for (const email of ['guest-1@example.com', 'guest-2@example.com']) {
    const link = await screen.findByLabelText<HTMLInputElement>(
      `Invitation link for ${email}`
    );
    expect(
      new URLSearchParams(new URL(link.value).hash.slice(1)).get('token')
    ).toBe(email);
  }
  expect(
    screen.queryByLabelText('Invitation link for member@example.com')
  ).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent(
    'removed@example.com: Not available.'
  );
  expect(
    screen.getAllByRole('button', { name: /^Do not invite/ })
  ).toHaveLength(1);
  expect(
    screen.getByRole('button', { name: 'Do not invite removed@example.com' })
  ).toBeEnabled();
});

it.each(['page', 'space'] as const)(
  'adds someone picked from outside to a %s without a link',
  async (place) => {
    const executeMutation = vi.fn(
      async (input: { type: string; action?: string }) =>
        input.type === 'invitee.search'
          ? {
              success: true,
              output: {
                people: [
                  {
                    name: 'Rin',
                    email: 'rin@example.com',
                    avatar: null,
                    inWorkspace: false,
                    currentRole: null,
                  },
                ],
              },
            }
          : {
              success: true,
              output: { action: input.action, invitations: [], viewers: [] },
            }
    );
    window.colanode = {
      executeMutation,
      executeQuery: vi.fn(async () => ({ groups: [], grants: [] })),
    } as never;
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceContext.Provider
          value={
            {
              accountId: 'owner',
              userId: 'admin',
              workspaceId: 'ws',
              role: 'owner',
            } as never
          }
        >
          {place === 'page' ? (
            <PageShareDialog pageId="page" onClose={() => {}} />
          ) : (
            <SpaceInvitationDialog spaceId="space" onClose={() => {}} />
          )}
        </WorkspaceContext.Provider>
      </QueryClientProvider>
    );
    const field = await screen.findByLabelText('Name or email');
    await vi.waitFor(() => expect(field).toBeEnabled());
    await user.type(field, 'rin');
    await user.click(await screen.findByRole('option', { name: /Rin/ }));
    expect(screen.getByRole('note')).toHaveTextContent(
      'adds them as a guest right away'
    );
    await user.click(screen.getByRole('button', { name: 'Invite' }));
    await vi.waitFor(() =>
      expect(executeMutation).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'invite',
          email: 'rin@example.com',
          direct: true,
        })
      )
    );
    await vi.waitFor(() => expect(field).toBeEnabled());
    expect(screen.queryByLabelText(/^Invitation link for/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  }
);
