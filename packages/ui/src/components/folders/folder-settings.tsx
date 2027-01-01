import {
  Copy,
  FolderInput,
  Image,
  LetterText,
  Settings,
  Trash2,
} from 'lucide-react';
import { Fragment, useState } from 'react';

import { LocalFolderNode } from '@colanode/client/types';
import { NodeRole, hasNodeRole } from '@colanode/core';
import { NodeCollaboratorAudit } from '@colanode/ui/components/collaborators/node-collaborator-audit';
import { FolderUpdateDialog } from '@colanode/ui/components/folders/folder-update-dialog';
import {
  NodeDeleteDialog,
  useNodeDelete,
} from '@colanode/ui/components/nodes/node-delete-dialog';
import { NodeMoveDialog } from '@colanode/ui/components/nodes/node-move-dialog';
import { NodeMoveLabel } from '@colanode/ui/components/nodes/node-move-label';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@colanode/ui/components/ui/dropdown-menu';

interface FolderSettingsProps {
  folder: LocalFolderNode;
  role: NodeRole;
}

export const FolderSettings = ({ folder, role }: FolderSettingsProps) => {
  const [showUpdateDialog, setShowUpdateDialog] = useState(false);
  const [showMove, setShowMove] = useState(false);
  const [showDeleteDialog, setShowDeleteModal] = useState(false);
  const deleteNode = useNodeDelete();

  const canEdit = hasNodeRole(role, 'editor');
  // The server lets nobody else delete a folder, or move one.
  const canManage = hasNodeRole(role, 'admin');

  return (
    <Fragment>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Settings className="size-4 cursor-pointer text-muted-foreground hover:text-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="bottom" className="mr-2 w-80">
          <DropdownMenuLabel>{folder.name}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="flex items-center gap-2 cursor-pointer"
            onClick={() => {
              if (!canEdit) {
                return;
              }

              setShowUpdateDialog(true);
            }}
            disabled={!canEdit}
          >
            <LetterText className="size-4" />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem
            className="flex items-center gap-2 cursor-pointer"
            disabled={!canEdit}
            onClick={() => {
              if (!canEdit) {
                return;
              }

              setShowUpdateDialog(true);
            }}
          >
            <Image className="size-4" />
            Update icon
          </DropdownMenuItem>
          <DropdownMenuItem
            className="flex items-center gap-2 cursor-pointer"
            disabled={!canManage}
            onSelect={() => setShowMove(true)}
          >
            <FolderInput className="size-4" />
            <NodeMoveLabel canMove={canManage} />
          </DropdownMenuItem>
          <DropdownMenuItem className="flex items-center gap-2" disabled>
            <Copy className="size-4" />
            Duplicate
          </DropdownMenuItem>
          <DropdownMenuItem
            className="flex items-center gap-2 cursor-pointer"
            onClick={() => {
              if (!canManage) {
                return;
              }

              deleteNode(folder.id, () => setShowDeleteModal(true));
            }}
            disabled={!canManage}
          >
            <Trash2 className="size-4" />
            Delete
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Created by</DropdownMenuLabel>
          <DropdownMenuItem>
            <NodeCollaboratorAudit
              collaboratorId={folder.createdBy}
              date={folder.createdAt}
            />
          </DropdownMenuItem>
          {folder.updatedBy && folder.updatedAt && (
            <Fragment>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>Last updated by</DropdownMenuLabel>
              <DropdownMenuItem>
                <NodeCollaboratorAudit
                  collaboratorId={folder.updatedBy}
                  date={folder.updatedAt}
                />
              </DropdownMenuItem>
            </Fragment>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {showMove && (
        <NodeMoveDialog node={folder} onClose={() => setShowMove(false)} />
      )}
      <NodeDeleteDialog
        id={folder.id}
        title="Are you sure you want delete this folder?"
        description="The pages, databases, folders and files in it are deleted as well, for everyone."
        open={showDeleteDialog}
        onOpenChange={setShowDeleteModal}
      />
      <FolderUpdateDialog
        folder={folder}
        role={role}
        open={showUpdateDialog}
        onOpenChange={setShowUpdateDialog}
      />
    </Fragment>
  );
};
