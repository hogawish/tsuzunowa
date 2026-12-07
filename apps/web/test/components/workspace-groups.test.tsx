import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { GroupManageMutationInput } from '@colanode/client/mutations/groups';
import type { QueryInput } from '@colanode/client/queries';
import { GroupAccess } from '@colanode/ui/components/collaborators/group-access';
import { WorkspaceGroups } from '@colanode/ui/components/workspaces/workspace-groups';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

const mount = (element: React.ReactNode, role: 'owner' | 'guest' = 'owner') => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={client}>
      <WorkspaceContext.Provider
        value={{
          workspaceId: 'workspace',
          userId: 'actor',
          accountId: 'account',
          role,
          collections: {} as never,
        }}
      >
        {element}
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );
};

describe('group management UI', () => {
  it('creates a group, adds and removes a member, and confirms deletion through the typed mutation', async () => {
    let groups: {
      id: string;
      name: string;
      description: string;
      members: { userId: string; name: string }[];
    }[] = [];
    const mutate = vi.fn(async (input: GroupManageMutationInput) => {
      expect(input.type).toBe('group.manage');
      expect(input.userId).toBe('actor');
      if (input.action === 'create')
        groups = [
          {
            id: 'group',
            name: input.name,
            description: input.description,
            members: [],
          },
        ];
      if (input.action === 'member.add')
        groups = groups.map((group) => ({
          ...group,
          members: [{ userId: input.targetUserId, name: 'Background Artist' }],
        }));
      if (input.action === 'member.remove')
        groups = groups.map((group) => ({ ...group, members: [] }));
      if (input.action === 'delete') groups = [];
      return { success: true, output: { groupId: 'group' } };
    });
    window.colanode = {
      executeQuery: vi.fn(async (input: QueryInput) =>
        input.type === 'group.list'
          ? structuredClone(groups)
          : [{ id: 'member', name: 'Background Artist', role: 'collaborator' }]
      ),
      executeMutation: mutate,
    } as never;
    mount(<WorkspaceGroups />);
    await screen.findByText('No groups yet.');
    fireEvent.change(screen.getByLabelText('New group name'), {
      target: { value: 'Background' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }));
    const article = await screen.findByRole('article', {
      name: 'Group Background',
    });
    await waitFor(() =>
      expect(
        within(article).getByLabelText('Add member to Background')
      ).toHaveTextContent('Background Artist')
    );
    fireEvent.change(
      within(article).getByLabelText('Add member to Background'),
      { target: { value: 'member' } }
    );
    fireEvent.click(
      within(article).getByRole('button', { name: 'Add member' })
    );
    const remove = await within(article).findByRole('button', {
      name: 'Remove Background Artist from Background',
    });
    fireEvent.click(remove);
    await waitFor(() =>
      expect(
        within(article).queryByRole('button', {
          name: 'Remove Background Artist from Background',
        })
      ).not.toBeInTheDocument()
    );
    fireEvent.click(
      within(article).getByRole('button', { name: 'Delete group' })
    );
    expect(groups).toHaveLength(1);
    fireEvent.click(
      within(article).getByRole('button', { name: 'Confirm delete' })
    );
    await screen.findByText('No groups yet.');
    expect(mutate.mock.calls.map(([input]) => input.action)).toEqual([
      'create',
      'member.add',
      'member.remove',
      'delete',
    ]);
  });

  it('sets, changes, and removes a group grant without representing viewer as deny', async () => {
    let grants: { groupId: string; name: string; role: string }[] = [];
    const mutate = vi.fn(async (input: GroupManageMutationInput) => {
      expect(input.targetId).toBe('space');
      grants =
        input.action === 'grant.remove'
          ? []
          : [{ groupId: input.groupId, name: 'Animation', role: input.role }];
      return { success: true, output: { groupId: 'group' } };
    });
    window.colanode = {
      executeQuery: vi.fn(async () => ({
        groups: [{ id: 'group', name: 'Animation' }],
        grants: structuredClone(grants),
      })),
      executeMutation: mutate,
    } as never;
    mount(<GroupAccess targetId="space" />);
    const choose = await screen.findByLabelText('Group to share with');
    fireEvent.change(choose, { target: { value: 'group' } });
    fireEvent.change(screen.getByLabelText('New group access'), {
      target: { value: 'editor' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add group' }));
    const access = await screen.findByLabelText('Access for Animation');
    expect(access).toHaveValue('editor');
    await waitFor(() => expect(choose).toHaveValue(''));
    expect(screen.getByRole('button', { name: 'Add group' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('New group access'), {
      target: { value: 'viewer' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add group' }));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(access).toHaveValue('editor');
    fireEvent.change(access, { target: { value: 'viewer' } });
    await waitFor(() =>
      expect(screen.getByLabelText('Access for Animation')).toHaveValue(
        'viewer'
      )
    );
    expect(
      screen.queryByRole('option', { name: /deny/i })
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Remove access for group Animation' })
    );
    await waitFor(() =>
      expect(
        screen.queryByLabelText('Access for Animation')
      ).not.toBeInTheDocument()
    );
    expect(
      mutate.mock.calls.map(([input]) => [input.action, input.role])
    ).toEqual([
      ['grant.set', 'editor'],
      ['grant.set', 'viewer'],
      ['grant.remove', undefined],
    ]);
  });

  it('does not load the group directory or offer management to a guest', async () => {
    const executeQuery = vi.fn();
    window.colanode = { executeQuery } as never;
    mount(<WorkspaceGroups />, 'guest');
    expect(
      screen.queryByRole('region', { name: 'Workspace groups' })
    ).not.toBeInTheDocument();
    expect(executeQuery).not.toHaveBeenCalled();
  });
});
