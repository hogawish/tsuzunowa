import { Copy, Settings, Trash2 } from 'lucide-react';
import { Fragment, useState } from 'react';

import { LocalFileNode } from '@colanode/client/types';
import { NodeRole, hasNodeRole } from '@colanode/core';
import {
  NodeDeleteDialog,
  useNodeDelete,
} from '@colanode/ui/components/nodes/node-delete-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@colanode/ui/components/ui/dropdown-menu';
import { useNode } from '@colanode/ui/contexts/node';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

interface FileSettingsProps {
  file: LocalFileNode;
  role: NodeRole;
}

export const FileSettings = ({ file, role }: FileSettingsProps) => {
  const workspace = useWorkspace();
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const deleteNode = useNodeDelete();
  const { breadcrumb } = useNode();
  const parent = breadcrumb.find(({ id }) => id === file.parentId);
  // The page would look different, and the file cannot be brought back.
  const inLockedPage =
    (parent?.type === 'page' || parent?.type === 'record') && !!parent.locked;
  const canDelete =
    !inLockedPage &&
    (file.createdBy === workspace.userId || hasNodeRole(role, 'editor'));

  return (
    <Fragment>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Settings className="size-4 cursor-pointer text-muted-foreground hover:text-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="bottom" className="mr-2 w-56">
          <DropdownMenuItem className="flex items-center gap-2" disabled>
            <Copy className="size-4" />
            Duplicate
          </DropdownMenuItem>
          <DropdownMenuItem
            className="flex items-center gap-2 cursor-pointer"
            onClick={() => {
              if (!canDelete) {
                return;
              }

              deleteNode(file.id, () => setShowDeleteModal(true));
            }}
            disabled={!canDelete}
          >
            <Trash2 className="size-4" />
            {inLockedPage ? 'Delete (unlock the page first)' : 'Delete'}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {canDelete && (
        <NodeDeleteDialog
          id={file.id}
          title="Are you sure you want delete this file?"
          description="This file will no longer be accessible."
          open={showDeleteModal}
          onOpenChange={setShowDeleteModal}
        />
      )}
    </Fragment>
  );
};
