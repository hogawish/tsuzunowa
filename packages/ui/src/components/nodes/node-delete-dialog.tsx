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
import { useHasServer, useServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { leaveNode } from '@colanode/ui/lib/leave-node';
import {
  isKeptWhenDeleted,
  offerUndo,
  restoreNote,
} from '@colanode/ui/lib/trash';

interface NodeDeleteDialogProps {
  id: string;
  title: string;
  /** What is deleted. Whether it can be restored is added here. */
  description: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Deletes at once what can be taken back, and says so. For a Space, and for
 * what is not kept, it leaves it to `ask`.
 */
export const useNodeDelete = () => {
  const { collections, userId } = useWorkspace();
  const isKept = !!useServer().attributes?.trashDays;
  const router = useRouter();

  return (id: string, ask: () => void) => {
    const node = isKept ? collections.nodes.get(id) : undefined;
    if (!node || node.type === 'space' || !isKeptWhenDeleted(node)) {
      ask();
      return;
    }
    const name = 'name' in node ? node.name : undefined;
    const deletion = collections.nodes.delete(id);
    const wasOpen = leaveNode(router, userId, id);
    const leftTo = router.latestLocation.pathname;
    deletion.isPersisted.promise.then(
      () =>
        offerUndo(`Deleted “${name || 'Untitled'}”`, userId, [id], () => {
          // Not if they have gone on to something else since.
          if (wasOpen && router.latestLocation.pathname === leftTo)
            void router.navigate({
              to: '/workspace/$userId/$nodeId',
              params: { userId, nodeId: id },
            });
        }),
      // The write says itself that it failed.
      () => {}
    );
  };
};

const RestoreNote = ({ id }: { id: string }) => {
  const { collections } = useWorkspace();
  const days = useServer().attributes?.trashDays;
  const node = days ? collections.nodes.get(id) : undefined;
  return days && node && isKeptWhenDeleted(node)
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
            {hasServer ? (
              <>
                {description} <RestoreNote id={id} />
              </>
            ) : (
              'It goes to the trash with everything in it, and can be put back from there for 30 days.'
            )}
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
