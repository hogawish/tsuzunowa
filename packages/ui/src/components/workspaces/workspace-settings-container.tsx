import { eq, useLiveQuery } from '@tanstack/react-db';
import { toast } from 'sonner';

import { collections } from '@colanode/ui/collections';
import { AccessMonitor } from '@colanode/ui/components/accounts/access-monitor';
import { WorkspaceAgentKeys } from '@colanode/ui/components/accounts/agent-keys';
import { Container } from '@colanode/ui/components/layouts/containers/container';
import { LibrarySettings } from '@colanode/ui/components/libraries/library-settings';
import { Link } from '@colanode/ui/components/ui/link';
import { Separator } from '@colanode/ui/components/ui/separator';
import { WorkspaceCloud } from '@colanode/ui/components/workspaces/workspace-cloud';
import { WorkspaceDelete } from '@colanode/ui/components/workspaces/workspace-delete';
import { WorkspaceForm } from '@colanode/ui/components/workspaces/workspace-form';
import { WorkspaceNotFound } from '@colanode/ui/components/workspaces/workspace-not-found';
import { WorkspaceNotionConnections } from '@colanode/ui/components/workspaces/workspace-notion-connections';
import { WorkspaceNotionSyncSettings } from '@colanode/ui/components/workspaces/workspace-notion-sync-settings';
import { WorkspaceSettingsBreadcrumb } from '@colanode/ui/components/workspaces/workspace-settings-breadcrumb';
import { WorkspaceSpaceCreationPolicy } from '@colanode/ui/components/workspaces/workspace-space-creation-policy';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

export const WorkspaceSettingsContainer = () =>
  useHasServer() ? <SharedWorkspaceSettings /> : <LibrarySettings />;

const SharedWorkspaceSettings = () => {
  const workspace = useWorkspace();
  const { mutate, isPending } = useMutation();

  const currentWorkspaceQuery = useLiveQuery(
    (q) =>
      q
        .from({ workspaces: collections.workspaces })
        .where(({ workspaces }) => eq(workspaces.userId, workspace.userId))
        .select(({ workspaces }) => ({
          name: workspaces.name,
          description: workspaces.description,
          avatar: workspaces.avatar,
        })),
    [workspace.userId]
  );

  const currentWorkspace = currentWorkspaceQuery.data?.[0];
  const canEdit = workspace.role === 'owner';

  if (!currentWorkspace) {
    return <WorkspaceNotFound />;
  }

  return (
    <Container type="full" breadcrumb={<WorkspaceSettingsBreadcrumb />}>
      <div className="max-w-4xl space-y-8">
        <div className="space-y-6">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">General</h2>
            <Separator className="mt-3" />
          </div>
          <WorkspaceForm
            readOnly={!canEdit}
            values={{
              name: currentWorkspace.name,
              description: currentWorkspace.description ?? '',
              avatar: currentWorkspace.avatar ?? null,
            }}
            onSubmit={(values) => {
              mutate({
                input: {
                  type: 'workspace.update',
                  userId: workspace.userId,
                  name: values.name,
                  description: values.description,
                  avatar: values.avatar ?? null,
                },
                onSuccess() {
                  toast.success('Workspace updated');
                },
                onError(error) {
                  toast.error(error.message);
                },
              });
            }}
            isSaving={isPending}
            saveText="Update"
          />
        </div>

        {(workspace.role === 'owner' || workspace.role === 'admin') && (
          <Link
            from="/workspace/$userId"
            to="groups"
            className="block text-sm underline"
          >
            Manage groups →
          </Link>
        )}
        {(workspace.role === 'owner' || workspace.role === 'admin') && (
          <div className="space-y-6">
            <WorkspaceSpaceCreationPolicy key={workspace.userId} />
            <WorkspaceAgentKeys key={workspace.userId} />
            <AccessMonitor
              key={workspace.workspaceId}
              accountId={workspace.accountId}
              workspaceId={workspace.workspaceId}
            />
            <WorkspaceNotionSyncSettings key={workspace.userId} />
          </div>
        )}
        <WorkspaceCloud />
        {(workspace.role === 'owner' || workspace.role === 'admin') && (
          <WorkspaceNotionConnections key={workspace.userId} />
        )}

        {workspace.role === 'owner' && (
          <div className="space-y-6">
            <div>
              <h2 className="text-2xl font-semibold tracking-tight">
                Danger Zone
              </h2>
              <Separator className="mt-3" />
            </div>
            <WorkspaceDelete name={currentWorkspace.name} />
          </div>
        )}
      </div>
    </Container>
  );
};
