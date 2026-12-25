import { useLiveQuery } from '@tanstack/react-db';
import { useState } from 'react';

import { Container } from '@colanode/ui/components/layouts/containers/container';
import { Link } from '@colanode/ui/components/ui/link';
import { Separator } from '@colanode/ui/components/ui/separator';
import { WorkspaceUserInvite } from '@colanode/ui/components/workspaces/workspace-user-invite';
import { WorkspaceUserList } from '@colanode/ui/components/workspaces/workspace-user-list';
import { WorkspaceUserPageAccess } from '@colanode/ui/components/workspaces/workspace-user-page-access';
import { WorkspaceUsersBreadcrumb } from '@colanode/ui/components/workspaces/workspace-users-breadcrumb';
import { useApp } from '@colanode/ui/contexts/app';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const WorkspaceUsersContainer = () => {
  const workspace = useWorkspace();
  const app = useApp();
  const canEditUsers = workspace.role === 'owner' || workspace.role === 'admin';
  const [pageAccess, setPageAccess] = useState<{
    viewerId: string;
    name: string;
  } | null>(null);

  const usersQuery = useLiveQuery(
    (q) => q.from({ users: workspace.collections.users }),
    [workspace.userId]
  );
  // A user without a role has not been set up yet.
  const users = usersQuery.data.filter((user) => user.role);

  return (
    <Container type="full" breadcrumb={<WorkspaceUsersBreadcrumb />}>
      <div className="max-w-4xl space-y-8">
        {canEditUsers && (
          <Link
            from="/workspace/$userId"
            to="groups"
            className="inline-flex rounded-md border px-3 py-2 text-sm"
          >
            Manage groups
          </Link>
        )}
        {canEditUsers && (
          <div className="space-y-6">
            <div>
              <h2 className="text-2xl font-semibold tracking-tight">Invite</h2>
              <Separator className="mt-3" />
            </div>
            <WorkspaceUserInvite />
          </div>
        )}

        <div className="space-y-6">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">Users</h2>
            <p className="text-sm text-muted-foreground mt-1">
              The list of all users on the workspace
            </p>
            <Separator className="mt-3" />
          </div>
          <WorkspaceUserList
            users={users}
            canEdit={canEditUsers}
            onPageAccess={
              canEditUsers && app.type === 'web' ? setPageAccess : undefined
            }
          />
        </div>
      </div>
      {pageAccess && (
        <WorkspaceUserPageAccess
          {...pageAccess}
          onClose={() => setPageAccess(null)}
        />
      )}
    </Container>
  );
};
