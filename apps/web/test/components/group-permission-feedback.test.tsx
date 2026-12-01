import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { YourGroupAccess } from '@colanode/ui/components/collaborators/your-group-access';
import { SpaceForm } from '@colanode/ui/components/spaces/space-form';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@colanode/ui/hooks/use-is-mobile', () => ({
  useIsMobile: () => false,
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => <span>Space icon</span>,
}));
vi.mock('@colanode/ui/components/avatars/avatar-popover', () => ({
  AvatarPopover: ({ children }: { children: React.ReactNode }) => (
    <button aria-label="Edit Space icon">{children}</button>
  ),
}));

it('shows only the current user group sources applying to the target, without access management controls', async () => {
  const executeQueryAndSubscribe = vi.fn(
    async (_key: string, _input: unknown) => [
      {
        groupId: 'everyone',
        targetId: 'space',
        name: 'Everyone',
        role: 'viewer',
      },
      {
        groupId: 'animation',
        targetId: 'space',
        name: 'Animation',
        role: 'editor',
      },
      {
        groupId: 'other',
        targetId: 'another-space',
        name: 'Other project',
        role: 'editor',
      },
    ]
  );
  window.colanode = { executeQueryAndSubscribe } as never;
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false, gcTime: 0 } },
        })
      }
    >
      <WorkspaceContext.Provider value={{ userId: 'actor' } as never}>
        <YourGroupAccess nodeIds={['space']} />
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );
  await screen.findByText('Animation');
  expect(screen.getByText('Everyone')).toBeInTheDocument();
  expect(screen.getByText('Can edit')).toBeInTheDocument();
  expect(screen.getByText('Can view')).toBeInTheDocument();
  expect(screen.queryByText('Other project')).not.toBeInTheDocument();
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'Add group' })
  ).not.toBeInTheDocument();
  expect(executeQueryAndSubscribe.mock.calls[0]?.[1]).toEqual({
    type: 'group.sources',
    userId: 'actor',
  });
});

it('makes readonly Space metadata visibly disabled and prevents submit and avatar editing', () => {
  const onSubmit = vi.fn();
  render(
    <SpaceForm
      values={{
        name: 'Production',
        description: 'Synthetic',
        tags: 'test',
        avatar: null,
      }}
      readOnly
      onSubmit={onSubmit}
      submitText="Update"
    />
  );
  const name = screen.getByLabelText('Name *');
  expect(name).toBeDisabled();
  expect(screen.getByLabelText('Description')).toBeDisabled();
  expect(screen.getByLabelText('Tags')).toBeDisabled();
  expect(
    screen.queryByRole('button', { name: 'Update' })
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'Edit Space icon' })
  ).not.toBeInTheDocument();
  fireEvent.submit(name.closest('form')!);
  expect(onSubmit).not.toHaveBeenCalled();
});
