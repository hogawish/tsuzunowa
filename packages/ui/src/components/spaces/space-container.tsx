import { useState } from 'react';

import { LocalSpaceNode } from '@colanode/client/types';
import { NodeRole, hasNodeRole, hasWorkspaceRole } from '@colanode/core';
import { NodeCollaborators } from '@colanode/ui/components/collaborators/node-collaborators';
import { SpaceAdminRecords } from '@colanode/ui/components/spaces/space-admin-records';
import { SpaceDelete } from '@colanode/ui/components/spaces/space-delete';
import { SpaceDownloads } from '@colanode/ui/components/spaces/space-downloads';
import {
  SpaceForm,
  SpaceFormValues,
} from '@colanode/ui/components/spaces/space-form';
import { SpaceInvitationDialog } from '@colanode/ui/components/spaces/space-invitation-dialog';
import { Button } from '@colanode/ui/components/ui/button';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { parseSpaceTags } from '@colanode/ui/lib/spaces';

interface SpaceContainerProps {
  space: LocalSpaceNode;
  role: NodeRole;
}

export const SpaceContainer = ({ space, role }: SpaceContainerProps) => {
  const workspace = useWorkspace();
  const hasServer = useHasServer();
  const [showInvitations, setShowInvitations] = useState(false);

  const canEdit = hasNodeRole(role, 'admin');
  const canDelete = hasNodeRole(role, 'admin');
  const canInvite = canEdit && hasWorkspaceRole(workspace.role, 'admin');

  const handleSubmit = (
    _: SpaceFormValues,
    { tags, ...edited }: Partial<SpaceFormValues>
  ) => {
    if (!canEdit) return;
    const nodes = workspace.collections.nodes;
    if (!nodes.has(space.id)) {
      return;
    }

    nodes.update(space.id, (draft) => {
      if (draft.type !== 'space') {
        return;
      }

      Object.assign(draft, edited);
      if (tags !== undefined) draft.tags = parseSpaceTags(tags);
    });
  };

  return (
    <div className="max-w-4xl space-y-8 w-full pb-10">
      <div className="space-y-6">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight">General</h2>
          <Separator className="mt-3" />
        </div>
        {!canEdit && (
          <p className="text-sm text-muted-foreground">
            Only Space admins can change these settings.
          </p>
        )}
        <SpaceForm
          values={{
            name: space.name,
            description: space.description ?? '',
            tags: space.tags?.join(', ') ?? '',
            avatar: space.avatar ?? null,
          }}
          readOnly={!canEdit}
          onSubmit={handleSubmit}
          submitText="Update"
        />
      </div>

      {hasServer && (
        <div className="space-y-6">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">
              Collaborators
            </h2>
            <Separator className="mt-3" />
          </div>
          {canInvite && (
            <Button variant="outline" onClick={() => setShowInvitations(true)}>
              Invite to Space
            </Button>
          )}
          {showInvitations && canInvite && (
            <SpaceInvitationDialog
              spaceId={space.id}
              onClose={() => setShowInvitations(false)}
            />
          )}
          <NodeCollaborators node={space} nodes={[space]} role={role} />
          {canEdit && <SpaceAdminRecords spaceId={space.id} />}
        </div>
      )}

      {canEdit && hasServer && workspace.kind !== 'personal' && (
        <SpaceDownloads spaceId={space.id} />
      )}

      {canDelete && (
        <div className="space-y-6">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">
              Danger Zone
            </h2>
            <Separator className="mt-3" />
          </div>
          <SpaceDelete spaceId={space.id} />
        </div>
      )}
    </div>
  );
};
