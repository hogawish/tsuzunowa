import { useState } from 'react';

import type { LibraryBackup } from '@colanode/client/services';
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
import { Spinner } from '@colanode/ui/components/ui/spinner';

const describe = ({ createdAt }: LibraryBackup) =>
  new Date(createdAt).toLocaleString();

interface LibraryBackupsProps {
  backups: LibraryBackup[];
  onRestore: (name: string) => Promise<void>;
  /** What becomes of the library as it is now. */
  fate: string;
}

/** The copies the app makes by itself, and the way back to one of them. */
export const LibraryBackups = ({
  backups,
  onRestore,
  fate,
}: LibraryBackupsProps) => {
  const [chosen, setChosen] = useState<LibraryBackup>();
  const [isPending, setIsPending] = useState(false);

  const restore = async () => {
    if (!chosen) return;
    setIsPending(true);
    try {
      await onRestore(chosen.name);
    } finally {
      setIsPending(false);
      setChosen(undefined);
    }
  };

  if (backups.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">There are no copies yet.</p>
    );
  }
  return (
    <>
      <ul className="divide-y rounded-md border">
        {backups.map((backup) => (
          <li
            key={backup.name}
            className="flex items-center justify-between px-3 py-2 text-sm"
          >
            {describe(backup)}
            <Button
              variant="outline"
              size="sm"
              aria-label={`Go back to ${describe(backup)}`}
              onClick={() => setChosen(backup)}
            >
              Go back to this…
            </Button>
          </li>
        ))}
      </ul>
      <AlertDialog
        open={!!chosen}
        onOpenChange={(open) => {
          if (!open && !isPending) setChosen(undefined);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Go back to {chosen && describe(chosen)}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              What was written after that will no longer be shown. {fate}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
            <Button disabled={isPending} onClick={() => void restore()}>
              {isPending && <Spinner className="mr-1" />}
              Go back
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
