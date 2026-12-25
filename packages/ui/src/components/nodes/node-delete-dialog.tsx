import { useRouter } from '@tanstack/react-router';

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
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { leaveNode } from '@colanode/ui/lib/leave-node';

interface NodeDeleteDialogProps {
  id: string;
  title: string;
  description: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const NodeDeleteDialog = ({
  id,
  title,
  description,
  open,
  onOpenChange,
}: NodeDeleteDialogProps) => {
  const workspace = useWorkspace();
  const hasServer = useHasServer();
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
            {hasServer
              ? description
              : 'It goes to the trash with everything in it, and can be put back from there for 30 days.'}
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
