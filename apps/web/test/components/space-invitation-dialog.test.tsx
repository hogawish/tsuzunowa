import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { SpaceInvitationInput } from '@colanode/client/mutations';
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
  const executeMutation = vi.fn(async (input: SpaceInvitationInput) => ({
    success: true,
    output:
      input.action === 'list'
        ? { action: 'list', invitations: [] }
        : { action: 'invite', token: 'synthetic-space-invitation' },
  }));
  window.colanode = { executeMutation } as never;

  render(
    <WorkspaceContext.Provider
      value={{ accountId: 'owner', userId: 'admin' } as never}
    >
      <SpaceInvitationDialog spaceId="test-space" onClose={() => {}} />
    </WorkspaceContext.Provider>
  );

  const email = await screen.findByLabelText('Invitee email');
  await vi.waitFor(() => expect(email).toBeEnabled());
  fireEvent.change(email, { target: { value: 'guest@example.invalid' } });
  fireEvent.change(screen.getByLabelText('Space access'), {
    target: { value: 'editor' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Invite', exact: true }));
  const link = await screen.findByLabelText<HTMLInputElement>(
    'Space invitation link'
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
