import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { User } from '@colanode/client/types';
import { WorkspaceUserList } from '@colanode/ui/components/workspaces/workspace-user-list';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));

const user = (id: string, name: string, role: User['role']): User => ({
  id,
  name,
  email: `${id}@example.invalid`,
  role,
  avatar: null,
  customName: null,
  customAvatar: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: null,
});

const users = [
  user('u1', 'Sample Carol', 'collaborator'),
  user('u2', 'Sample Alice', 'owner'),
  user('u3', '見本 花子', 'guest'),
  user('u4', 'Example Bob', 'collaborator'),
];

const setup = (
  list = users,
  onPageAccess = vi.fn(),
  role: User['role'] = 'owner'
) => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider
        value={{
          workspaceId: 'workspace',
          userId: 'actor',
          accountId: 'account',
          role,
          collections: {} as never,
        }}
      >
        <WorkspaceUserList users={list} canEdit onPageAccess={onPageAccess} />
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );
  return onPageAccess;
};

const search = (value: string) =>
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search users' }), {
    target: { value },
  });
const choose = (name: string, value: string) =>
  fireEvent.change(screen.getByRole('combobox', { name }), {
    target: { value },
  });
const shown = () =>
  screen
    .queryAllByText(/@example\.invalid$/)
    .map((item) => item.textContent?.split('@')[0]);

it('finds users by the words of a name or by email', () => {
  setup();
  expect(shown()).toEqual(['u1', 'u2', 'u3', 'u4']);

  search('alice  SAMPLE');
  expect(shown()).toEqual(['u2']);
  expect(screen.getByRole('status')).toHaveTextContent('1 of 4 users');

  search('花子');
  expect(shown()).toEqual(['u3']);
  search('Ｕ４＠example');
  expect(shown()).toEqual(['u4']);

  search('nobody');
  expect(shown()).toEqual([]);
  expect(screen.getByText('No users match.')).toBeInTheDocument();
});

it('narrows the list to a role, together with the search', () => {
  setup();
  choose('Filter by role', 'collaborator');
  expect(shown()).toEqual(['u1', 'u4']);
  search('sample');
  expect(shown()).toEqual(['u1']);
});

it('sorts the users', () => {
  setup();
  choose('Sort users', 'newest');
  expect(shown()).toEqual(['u4', 'u3', 'u2', 'u1']);
  choose('Sort users', 'name');
  expect(shown().slice(0, 3)).toEqual(['u4', 'u2', 'u1']);
  choose('Sort users', 'role');
  expect(shown()).toEqual(['u2', 'u4', 'u1', 'u3']);
});

it('opens the page access of the user in the row', () => {
  const onPageAccess = setup();
  choose('Sort users', 'newest');
  search('alice');
  fireEvent.click(
    screen.getByRole('button', { name: 'Page access for Sample Alice' })
  );
  expect(onPageAccess).toHaveBeenCalledExactlyOnceWith({
    viewerId: 'u2',
    name: 'Sample Alice',
  });
});

it('searches users that are not on the first page', () => {
  setup(
    Array.from({ length: 130 }, (_, index) =>
      user(`n${String(index).padStart(3, '0')}`, `Person ${index}`, 'guest')
    )
  );
  expect(shown()).toHaveLength(50);
  search('n129@');
  expect(shown()).toEqual(['n129']);
});

it('offers a guest names only', () => {
  setup(
    users.map((item) => ({ ...item, email: '' })),
    undefined,
    'guest'
  );
  expect(screen.getByRole('searchbox')).toHaveAttribute(
    'placeholder',
    'Search by name'
  );
  expect(screen.queryByRole('option', { name: 'Email' })).toBeNull();
  search('alice');
  expect(screen.getByText('Sample Alice')).toBeInTheDocument();
  expect(screen.queryByText('Example Bob')).toBeNull();
});

it.each(['owner', 'admin', 'collaborator'] as const)(
  'lets the %s search and sort by email',
  (role) => {
    setup(undefined, undefined, role);
    expect(screen.getByRole('searchbox')).toHaveAttribute(
      'placeholder',
      'Search by name or email'
    );
    expect(screen.getByRole('option', { name: 'Email' })).toBeInTheDocument();
    expect(shown()).toHaveLength(4);
  }
);
