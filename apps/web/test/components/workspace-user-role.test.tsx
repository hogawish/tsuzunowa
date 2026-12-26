import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { WorkspaceKind, WorkspaceRole } from '@colanode/core';
import { WorkspaceUserRoleDropdown } from '@colanode/ui/components/workspaces/workspace-user-role-dropdown';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

const show = ({
  actor = 'owner',
  target = 'collaborator',
  userId = 'member',
  kind,
}: {
  actor?: WorkspaceRole;
  target?: WorkspaceRole;
  userId?: string;
  kind?: WorkspaceKind;
} = {}) => {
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
          role: actor,
          kind,
          collections: {
            users: new Map([['member', { name: 'Aki' }]]),
          } as never,
        }}
      >
        <WorkspaceUserRoleDropdown userId={userId} value={target} canEdit />
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );
  return executeMutation;
};

it('sends the person making the change and the person it is for', async () => {
  const executeMutation = show();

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

it('removes access only after it is confirmed', async () => {
  const executeMutation = show();
  const choose = async () => {
    fireEvent.keyDown(screen.getByText('Collaborator'), { key: 'Enter' });
    fireEvent.click(await screen.findByText('No access'));
    await screen.findByText('Remove Aki from the workspace?');
  };

  await choose();
  fireEvent.click(screen.getByText('Cancel'));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(executeMutation).not.toHaveBeenCalled();

  await choose();
  fireEvent.click(screen.getByText('Remove access'));
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
      type: 'user.role.update',
      userId: 'actor',
      targetUserId: 'member',
      role: 'none',
    })
  );
});

it.each([
  [0, null],
  [1, 'No one else is an active admin of 1 space they manage.'],
  [3, 'No one else is an active admin of 3 spaces they manage.'],
])(
  'says before a removal that %i spaces lose their only active admin',
  async (spacesWithoutOtherAdmin, warning) => {
    const executeMutation = show();
    const executeQuery = vi.fn().mockResolvedValue({
      spaces: 4,
      spacesWithoutOtherAdmin,
      pages: 0,
      groups: 0,
    });
    Object.assign(window.colanode, {
      executeQuery,
      executeQueryAndSubscribe: executeQuery,
      unsubscribeQuery: vi.fn(),
    });
    fireEvent.keyDown(screen.getByText('Collaborator'), { key: 'Enter' });
    fireEvent.click(await screen.findByText('No access'));
    await screen.findByText('Remove Aki from the workspace?');
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    if (warning)
      expect(screen.getByRole('alert').textContent).toContain(warning);
    else expect(screen.queryByRole('alert')).toBeNull();
    // It is a warning. The removal goes ahead.
    fireEvent.click(screen.getByText('Remove access'));
    await waitFor(() => expect(executeMutation).toHaveBeenCalledOnce());
  }
);

it('says so when the spaces could not be checked before a removal', async () => {
  show();
  const executeQuery = vi.fn().mockRejectedValue(new Error('offline'));
  Object.assign(window.colanode, {
    executeQuery,
    executeQueryAndSubscribe: executeQuery,
    unsubscribeQuery: vi.fn(),
  });
  fireEvent.keyDown(screen.getByText('Collaborator'), { key: 'Enter' });
  fireEvent.click(await screen.findByText('No access'));
  await screen.findByText(
    'Could not check which spaces they are the only admin of.'
  );
});

it('makes an owner only after it is confirmed', async () => {
  const executeMutation = show();
  const choose = async () => {
    fireEvent.keyDown(screen.getByText('Collaborator'), { key: 'Enter' });
    fireEvent.click(await screen.findByText('Owner'));
    await screen.findByText('Make Aki an owner of the workspace?');
    expect(screen.getByRole('alertdialog').textContent).toContain(
      'delete the workspace'
    );
  };

  await choose();
  fireEvent.click(screen.getByText('Cancel'));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(executeMutation).not.toHaveBeenCalled();

  await choose();
  fireEvent.click(screen.getByText('Make owner'));
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
      type: 'user.role.update',
      userId: 'actor',
      targetUserId: 'member',
      role: 'owner',
    })
  );
});

const names = {
  owner: 'Owner',
  admin: 'Admin',
  collaborator: 'Collaborator',
  guest: 'Guest',
  none: 'No access',
};
const everyone = Object.values(names);
const belowAdmin = ['Collaborator', 'Guest', 'No access'];

it.each<[WorkspaceRole, WorkspaceRole, WorkspaceKind | undefined, string[]]>([
  ['owner', 'collaborator', undefined, everyone],
  ['owner', 'owner', 'team', everyone],
  ['owner', 'none', 'team', everyone],
  ['owner', 'guest', 'personal', ['Admin', ...belowAdmin]],
  ['admin', 'collaborator', 'team', belowAdmin],
  ['admin', 'none', 'team', belowAdmin],
])(
  'offers an %s the roles the server accepts for an %s (%s)',
  async (actor, target, kind, expected) => {
    show({ actor, target, kind });
    fireEvent.keyDown(screen.getByText(names[target]), { key: 'Enter' });
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((item) => item.querySelector('p')?.textContent)).toEqual(
      expected
    );
  }
);

it.each<[WorkspaceRole, WorkspaceRole, string]>([
  ['owner', 'owner', 'actor'],
  ['admin', 'admin', 'actor'],
  ['admin', 'admin', 'member'],
  ['admin', 'owner', 'member'],
  ['collaborator', 'guest', 'member'],
])(
  'only shows the role when an %s cannot change the %s %s',
  (actor, target, userId) => {
    show({ actor, target, userId });
    fireEvent.keyDown(screen.getByText(names[target]), { key: 'Enter' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(
      screen.getByText(names[target]).getAttribute('aria-haspopup')
    ).toBeNull();
  }
);

it('lets a removed member back in without earlier access unless it is chosen', async () => {
  const executeMutation = show({ target: 'none' });
  const executeQuery = vi.fn().mockResolvedValue({
    spaces: 2,
    spacesWithoutOtherAdmin: 1,
    pages: 1,
    groups: 0,
  });
  Object.assign(window.colanode, {
    executeQuery,
    executeQueryAndSubscribe: executeQuery,
    unsubscribeQuery: vi.fn(),
  });
  const choose = async () => {
    fireEvent.keyDown(screen.getByText('No access'), { key: 'Enter' });
    fireEvent.click(await screen.findByText('Collaborator'));
    await screen.findByText('2 spaces, 1 shared page and 0 groups.');
  };
  const sent = {
    type: 'user.role.update',
    userId: 'actor',
    targetUserId: 'member',
    role: 'collaborator',
  };

  await choose();
  expect(screen.getByRole('alert').textContent).toContain('without an admin');
  fireEvent.click(screen.getByText('Let back in'));
  await waitFor(() => expect(executeMutation).toHaveBeenLastCalledWith(sent));

  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  await choose();
  fireEvent.click(screen.getByLabelText(/^Restore earlier access/));
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByText('Let back in'));
  await waitFor(() =>
    expect(executeMutation).toHaveBeenLastCalledWith({
      ...sent,
      restoreAccess: true,
    })
  );
  expect(executeMutation).toHaveBeenCalledTimes(2);
});
