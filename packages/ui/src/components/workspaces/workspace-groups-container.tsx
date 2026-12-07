import { Container } from '@colanode/ui/components/layouts/containers/container';
import { WorkspaceGroups } from '@colanode/ui/components/workspaces/workspace-groups';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
export const WorkspaceGroupsContainer = () => {
  const workspace = useWorkspace();
  return (
    <Container type="full" breadcrumb={<span>Groups</span>}>
      <div className="max-w-4xl">
        {workspace.role === 'owner' || workspace.role === 'admin' ? (
          <WorkspaceGroups />
        ) : (
          <p>Only workspace owners and admins can manage groups.</p>
        )}
      </div>
    </Container>
  );
};
