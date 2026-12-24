import type { User } from '@colanode/client/types';
import { compareString, type WorkspaceRole } from '@colanode/core';

export const workspaceUserSorts = [
  { value: 'oldest', name: 'Oldest first' },
  { value: 'newest', name: 'Newest first' },
  { value: 'name', name: 'Name' },
  { value: 'email', name: 'Email' },
  { value: 'role', name: 'Role' },
] as const;

export type WorkspaceUserSort = (typeof workspaceUserSorts)[number]['value'];

const roleOrder: WorkspaceRole[] = [
  'owner',
  'admin',
  'collaborator',
  'guest',
  'none',
];

const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase();

const byName = (a: User, b: User) =>
  collator.compare(a.name ?? '', b.name ?? '');
const byEmail = (a: User, b: User) =>
  collator.compare(a.email ?? '', b.email ?? '');
// The ids are in the order in which the users were added.
const byAge = (a: User, b: User) => compareString(a.id, b.id);

const comparators: Record<WorkspaceUserSort, (a: User, b: User) => number> = {
  oldest: byAge,
  newest: (a, b) => byAge(b, a),
  name: byName,
  email: byEmail,
  role: (a, b) =>
    roleOrder.indexOf(a.role) - roleOrder.indexOf(b.role) || byName(a, b),
};

/** The users whose name or email has every word of the search. */
export const listWorkspaceUsers = (
  users: readonly User[],
  options: {
    search: string;
    role: WorkspaceRole | 'all';
    sort: WorkspaceUserSort;
  }
): User[] => {
  const words = normalize(options.search).split(/\s+/).filter(Boolean);
  const compare = comparators[options.sort];

  return users
    .filter((user) => {
      if (options.role !== 'all' && user.role !== options.role) return false;
      const text = normalize(`${user.name ?? ''} ${user.email ?? ''}`);
      return words.every((word) => text.includes(word));
    })
    .sort((a, b) => compare(a, b) || byAge(a, b));
};
