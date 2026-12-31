import { useRouter } from '@tanstack/react-router';

import { getIdType, IdType } from '@colanode/core';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@colanode/ui/components/ui/alert-dialog';
import { Button } from '@colanode/ui/components/ui/button';
import { useServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { leaveNode } from '@colanode/ui/lib/leave-node';
import { restoreNote } from '@colanode/ui/lib/trash';

interface NodeDeleteDialogProps {
  id: string;
  title: string;
  /** What is deleted. Whether it can be restored is added here. */
  description: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const RestoreNote = ({ id }: { id: string }) => {
  const { collections } = useWorkspace();
  const days = useServer().attributes?.trashDays;
  const rootId =
    days && getIdType(id) !== IdType.Message
      ? collections.nodes.get(id)?.rootId
      : undefined;
  return days && rootId && getIdType(rootId) === IdType.Space
    ? restoreNote(days)
    : 'This action cannot be undone.';
};

export const NodeDeleteDialog = ({
  id,
  title,
  description,
  open,
  onOpenChange,
}: NodeDeleteDialogProps) => {
  const workspace = useWorkspace();
  const router = useRouter();

  const handleDelete = () => {
    workspace.collections.nodes.delete(id);
    leaveNode(router, workspace.userId, id);
    onOpenChange(false);
  };

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>
            {description} <RestoreNote id={id} />
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button variant="destructive" onClick={handleDelete}>
            Delete
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
