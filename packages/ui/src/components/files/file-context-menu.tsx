import { useNavigate } from '@tanstack/react-router';
import { Folder, Trash2 } from 'lucide-react';
import { Fragment, useState } from 'react';

import {
  NodeDeleteDialog,
  useNodeDelete,
} from '@colanode/ui/components/nodes/node-delete-dialog';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from '@colanode/ui/components/ui/context-menu';

interface FileContextMenuProps {
  id: string;
  children: React.ReactNode;
}

export const FileContextMenu = ({ id, children }: FileContextMenuProps) => {
  const navigate = useNavigate();
  const [openDelete, setOpenDelete] = useState(false);
  const deleteNode = useNodeDelete();

  return (
    <Fragment>
      <ContextMenu>
        <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
        <ContextMenuContent className="w-64">
          <ContextMenuItem
            onSelect={() => {
              navigate({
                from: '/workspace/$userId',
                to: '$nodeId',
                params: { nodeId: id },
              });
            }}
            className="pl-2"
          >
            <ContextMenuShortcut className="ml-0">
              <Folder className="mr-2 size-4" />
            </ContextMenuShortcut>
            Open
          </ContextMenuItem>
          <ContextMenuItem
            onClick={() => deleteNode(id, () => setOpenDelete(true))}
            className="flex items-center gap-x-2 pl-2 text-red-500 cursor-pointer"
          >
            <ContextMenuShortcut className="ml-0">
              <Trash2 className="size-4 text-red-500" />
            </ContextMenuShortcut>
            <span className="text-red-500">Delete</span>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <NodeDeleteDialog
        id={id}
        title="Are you sure you want delete this file?"
        description="This file will no longer be accessible."
        open={openDelete}
        onOpenChange={setOpenDelete}
      />
    </Fragment>
  );
};
