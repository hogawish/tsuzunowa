import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import type { LocalNode } from '@colanode/client/types';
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
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  countArchivedWith,
  setNodeArchived,
} from '@colanode/ui/lib/archive-node';

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : 'Could not archive this item.';

export const NodeArchiveDialog = ({
  node,
  onClose,
  onArchived,
}: {
  node: LocalNode;
  onClose: () => void;
  onArchived?: () => void;
}) => {
  const { userId } = useWorkspace();
  const [count, setCount] = useState<number>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const name = ('name' in node && node.name) || 'Untitled';

  useEffect(() => {
    let left = false;
    countArchivedWith(userId, node.id).then(
      (value) => !left && setCount(value),
      (cause) => !left && setError(messageOf(cause))
    );
    return () => {
      left = true;
    };
  }, [userId, node.id]);

  const archive = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await setNodeArchived(userId, node.id, true);
      toast.success(`Archived “${name}”`);
      onArchived?.();
      onClose();
    } catch (cause) {
      setError(messageOf(cause));
      setBusy(false);
    }
  };

  return (
    <AlertDialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Archive “{name}”?</AlertDialogTitle>
          <AlertDialogDescription>
            It leaves the sidebar and the ordinary search for everyone, and
            their browsers no longer keep what it holds. Nothing is deleted, and
            the same people can still open it to read. Restore it to edit it
            again.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : (
          <p role="status" className="text-sm">
            {count === undefined
              ? 'Checking what it holds…'
              : count === 0
                ? 'It holds nothing else.'
                : `${count.toLocaleString()} ${count === 1 ? 'item' : 'items'} inside it ${count === 1 ? 'is' : 'are'} archived with it.`}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button
            disabled={busy || count === undefined}
            onClick={() => void archive()}
          >
            {busy ? 'Archiving…' : 'Archive'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
