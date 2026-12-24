import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { WorkspaceUserRoleDropdown } from '@colanode/ui/components/workspaces/workspace-user-role-dropdown';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

it('sends the person making the change and the person it is for', async () => {
  const executeMutation = vi
    .fn()
    .mockResolvedValue({ success: true, output: { success: true } });
  window.colanode = { executeMutation } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider
        value={{
          workspaceId: 'workspace',
          userId: 'actor',
          accountId: 'account',
          role: 'owner',
          collections: {} as never,
        }}
      >
        <WorkspaceUserRoleDropdown
          userId="member"
          value="collaborator"
          canEdit
        />
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );

  fireEvent.keyDown(screen.getByText('Collaborator'), { key: 'Enter' });
  fireEvent.click(await screen.findByText('Admin'));
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
      type: 'user.role.update',
      userId: 'actor',
      targetUserId: 'member',
      role: 'admin',
    })
  );
});
