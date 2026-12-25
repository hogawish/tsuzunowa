import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { WorkspaceRole } from '@colanode/core';
import { WorkspaceSettingsContainer } from '@colanode/ui/components/workspaces/workspace-settings-container';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock(import('@tanstack/react-db'), async (importOriginal) => ({
  ...(await importOriginal()),
  useLiveQuery: (() => ({ data: [{ name: 'Example  team ' }] })) as never,
}));
vi.mock('@colanode/ui/collections', () => ({ collections: {} }));
vi.mock('@colanode/ui/components/layouts/containers/container', () => ({
  Container: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@colanode/ui/components/ui/link', () => ({ Link: () => null }));
vi.mock('@colanode/ui/components/accounts/agent-keys', () => ({
  WorkspaceAgentKeys: () => null,
}));
vi.mock('@colanode/ui/components/workspaces/workspace-form', () => ({
  WorkspaceForm: () => null,
}));
vi.mock('@colanode/ui/components/workspaces/workspace-cloud', () => ({
  WorkspaceCloud: () => null,
}));
vi.mock(
  '@colanode/ui/components/workspaces/workspace-notion-connections',
  () => ({ WorkspaceNotionConnections: () => null })
);
vi.mock(
  '@colanode/ui/components/workspaces/workspace-notion-sync-settings',
  () => ({ WorkspaceNotionSyncSettings: () => null })
);
vi.mock(
  '@colanode/ui/components/workspaces/workspace-space-creation-policy',
  () => ({ WorkspaceSpaceCreationPolicy: () => null })
);

const show = (role: WorkspaceRole) => {
  const executeMutation = vi
    .fn()
    .mockResolvedValue({ success: true, output: { id: 'workspace' } });
  window.colanode = { executeMutation } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider value={{ userId: 'actor', role } as never}>
        <WorkspaceSettingsContainer />
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );
  return executeMutation;
};

it.each(['admin', 'collaborator', 'guest'] as const)(
  'does not offer to delete the workspace to the role %s',
  (role) => {
    show(role);
    expect(screen.getByText('General')).toBeTruthy();
    expect(screen.queryByText('Danger Zone')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  }
);

it('deletes the workspace only after an owner has typed its name', async () => {
  const executeMutation = show('owner');
  const open = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await screen.findByRole('alertdialog');
  };
  const remove = () =>
    screen.getByRole<HTMLButtonElement>('button', { name: 'Delete' });
  const type = (value: string) =>
    fireEvent.change(screen.getByRole('textbox'), { target: { value } });

  await open();
  expect(remove().disabled).toBe(true);
  for (const wrong of ['Example', 'example  team', ' ']) {
    type(wrong);
    expect(remove().disabled).toBe(true);
  }
  fireEvent.click(remove());
  expect(executeMutation).not.toHaveBeenCalled();

  // What was typed does not wait for the next time the dialog is opened.
  type('Example  team');
  expect(remove().disabled).toBe(false);
  fireEvent.click(screen.getByText('Cancel'));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  await open();
  expect(remove().disabled).toBe(true);

  type('Example  team');
  fireEvent.click(remove());
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
      type: 'workspace.delete',
      userId: 'actor',
    })
  );
});
