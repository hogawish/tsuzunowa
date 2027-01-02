// Modified in the Tsuzunowa fork.
import { Copy, Lock, LockOpen, Settings, Trash2 } from 'lucide-react';
import { Fragment, useState } from 'react';

import { LocalRecordNode } from '@colanode/client/types';
import { NodeRole, hasNodeRole } from '@colanode/core';
import { NodeCollaboratorAudit } from '@colanode/ui/components/collaborators/node-collaborator-audit';
import {
  NodeDeleteDialog,
  useNodeDelete,
} from '@colanode/ui/components/nodes/node-delete-dialog';
import { PageExportMenuItem } from '@colanode/ui/components/pages/page-export';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@colanode/ui/components/ui/dropdown-menu';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useDuplicateNode } from '@colanode/ui/hooks/use-duplicate-node';
import { usePageLock } from '@colanode/ui/hooks/use-page-lock';

interface RecordSettingsProps {
  record: LocalRecordNode;
  role: NodeRole;
}

export const RecordSettings = ({ record, role }: RecordSettingsProps) => {
  const workspace = useWorkspace();
  const [showDeleteDialog, setShowDeleteModal] = useState(false);
  const deleteNode = useNodeDelete();
  const setLocked = usePageLock(record);
  const canEdit =
    !record.publicationId &&
    (record.createdBy === workspace.userId || hasNodeRole(role, 'editor'));
  const canDelete =
    canEdit &&
    !record.locked &&
    (record.createdBy === workspace.userId || hasNodeRole(role, 'admin'));
  // Adding a record to a database takes the role of an editor.
  const canDuplicate = !record.publicationId && hasNodeRole(role, 'editor');
  const duplicate = useDuplicateNode();

  return (
    <Fragment>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" aria-label="Record settings">
            <Settings className="size-4 cursor-pointer text-muted-foreground hover:text-foreground" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="bottom" className="mr-2 w-80">
          <DropdownMenuLabel>{record.name}</DropdownMenuLabel>
          <PageExportMenuItem />
          {canEdit && (
            <DropdownMenuItem
              className="flex items-center gap-2 cursor-pointer"
              onSelect={() => setLocked(!record.locked)}
            >
              {record.locked ? (
                <LockOpen className="size-4" />
              ) : (
                <Lock className="size-4" />
              )}
              {record.locked ? 'Unlock page' : 'Lock page'}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="flex items-center gap-2 cursor-pointer"
            disabled={!canDuplicate}
            onSelect={() => void duplicate(record)}
          >
            <Copy className="size-4" />
            Duplicate
          </DropdownMenuItem>
          <DropdownMenuItem
            className="flex items-center gap-2 cursor-pointer"
            onClick={() => {
              if (!canDelete) {
                return;
              }

              deleteNode(record.id, () => setShowDeleteModal(true));
            }}
            disabled={!canDelete}
          >
            <Trash2 className="size-4" />
            {canEdit && record.locked ? 'Delete (unlock first)' : 'Delete'}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Created by</DropdownMenuLabel>
          <DropdownMenuItem>
            <NodeCollaboratorAudit
              collaboratorId={record.createdBy}
              date={record.createdAt}
            />
          </DropdownMenuItem>
          {record.updatedBy && record.updatedAt && (
            <Fragment>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>Last updated by</DropdownMenuLabel>
              <DropdownMenuItem>
                <NodeCollaboratorAudit
                  collaboratorId={record.updatedBy}
                  date={record.updatedAt}
                />
              </DropdownMenuItem>
            </Fragment>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <NodeDeleteDialog
        id={record.id}
        title="Are you sure you want delete this record?"
        description="This record will no longer be accessible by you or others you've shared it with."
        open={showDeleteDialog}
        onOpenChange={setShowDeleteModal}
      />
    </Fragment>
  );
};
