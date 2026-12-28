import { useState } from 'react';
import { InView } from 'react-intersection-observer';

import type { User } from '@colanode/client/types';
import {
  canSeeEmailAddresses,
  type WorkspaceRole,
  workspaceRoleTexts,
} from '@colanode/core';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { WorkspaceUserRoleDropdown } from '@colanode/ui/components/workspaces/workspace-user-role-dropdown';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  listWorkspaceUsers,
  type WorkspaceUserSort,
  workspaceUserSorts,
} from '@colanode/ui/lib/workspace-users';

const USERS_PER_PAGE = 50;

interface WorkspaceUserListProps {
  users: User[];
  canEdit: boolean;
  onPageAccess?: (user: { viewerId: string; name: string }) => void;
}

export const WorkspaceUserList = ({
  users,
  canEdit,
  onPageAccess,
}: WorkspaceUserListProps) => {
  const showEmails = canSeeEmailAddresses(useWorkspace().role);
  const [search, setSearch] = useState('');
  const [role, setRole] = useState<WorkspaceRole | 'all'>('all');
  const [sort, setSort] = useState<WorkspaceUserSort>('oldest');
  const [limit, setLimit] = useState(USERS_PER_PAGE);

  const found = listWorkspaceUsers(users, { search, role, sort });
  const isFiltered = search.trim() !== '' || role !== 'all';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          aria-label="Search users"
          placeholder={
            showEmails ? 'Search by name or email' : 'Search by name'
          }
          className="min-w-48 flex-1"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setLimit(USERS_PER_PAGE);
          }}
        />
        <select
          aria-label="Filter by role"
          className="h-9 rounded-md border bg-background px-2 text-sm"
          value={role}
          onChange={(event) => {
            setRole(event.target.value as WorkspaceRole | 'all');
            setLimit(USERS_PER_PAGE);
          }}
        >
          <option value="all">All roles</option>
          {Object.entries(workspaceRoleTexts).map(([value, { name }]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
        <select
          aria-label="Sort users"
          className="h-9 rounded-md border bg-background px-2 text-sm"
          value={sort}
          onChange={(event) => {
            setSort(event.target.value as WorkspaceUserSort);
            setLimit(USERS_PER_PAGE);
          }}
        >
          {workspaceUserSorts
            .filter((item) => showEmails || item.value !== 'email')
            .map((item) => (
              <option key={item.value} value={item.value}>
                {item.name}
              </option>
            ))}
        </select>
      </div>
      <p role="status" className="text-sm text-muted-foreground">
        {isFiltered
          ? `${found.length} of ${users.length} users`
          : `${users.length} users`}
      </p>
      <div className="flex flex-col gap-3">
        {found.slice(0, limit).map((user) => {
          const name = user.name ?? 'Unknown';

          return (
            <div key={user.id} className="flex items-center space-x-3">
              <Avatar id={user.id} name={name} avatar={user.avatar} />
              <div className="grow">
                <p className="text-sm font-medium leading-none">{name}</p>
                <p className="text-sm text-muted-foreground">
                  {user.email ?? ' '}
                </p>
              </div>
              <WorkspaceUserRoleDropdown
                userId={user.id}
                value={user.role}
                canEdit={canEdit}
              />
              {onPageAccess && (
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={`Page access for ${name}`}
                  onClick={() => onPageAccess({ viewerId: user.id, name })}
                >
                  Page access
                </Button>
              )}
            </div>
          );
        })}
        {found.length === 0 && isFiltered && (
          <p className="text-sm text-muted-foreground">No users match.</p>
        )}
        {found.length > limit && (
          <InView
            // A new one for each page: it only reports when it comes into view.
            key={limit}
            rootMargin="200px"
            onChange={(inView) => {
              if (inView) setLimit(limit + USERS_PER_PAGE);
            }}
          />
        )}
      </div>
    </div>
  );
};
