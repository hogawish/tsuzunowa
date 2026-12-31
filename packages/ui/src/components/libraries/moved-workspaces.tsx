import { useState } from 'react';

import type { LibraryMoved } from '@colanode/client/services';
import { formatDate } from '@colanode/core';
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

/** The trash of the first screen: workspaces that are on a server now. */
export const MovedWorkspaces = ({
  moved,
  disabled,
  onOpen,
  onRestore,
  onDelete,
}: {
  moved: LibraryMoved[];
  disabled: boolean;
  onOpen: (moved: LibraryMoved) => void;
  onRestore: (moved: LibraryMoved) => void;
  onDelete: (moved: LibraryMoved) => void;
}) => {
  const [asked, setAsked] = useState<{
    moved: LibraryMoved;
    action: 'restore' | 'delete';
  }>();
  if (moved.length === 0) return null;
  const isRestore = asked?.action === 'restore';
  return (
    <section aria-label="Trash" className="flex flex-col gap-2 border-t pt-6">
      <h2 className="font-semibold">Trash</h2>
      <ul className="flex flex-col gap-3">
        {moved.map((item) => (
          <li key={item.id} className="space-y-1 text-sm">
            <p className="truncate font-medium">{item.name}</p>
            <p className="text-muted-foreground">
              Moved to {new URL(item.origin).host}. Kept here until{' '}
              {formatDate(item.expiresAt)}.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => onOpen(item)}
              >
                Open on the server
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled}
                aria-label={`Restore ${item.name}`}
                onClick={() => setAsked({ moved: item, action: 'restore' })}
              >
                Restore…
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled}
                aria-label={`Delete ${item.name} for good`}
                onClick={() => setAsked({ moved: item, action: 'delete' })}
              >
                Delete for good…
              </Button>
            </div>
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">
        Copies in a folder you chose are not removed.
      </p>
      <AlertDialog
        open={!!asked}
        onOpenChange={(open) => !open && setAsked(undefined)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {isRestore
                ? `Restore ${asked.moved.name}?`
                : `Delete ${asked?.moved.name} from this device?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {isRestore
                ? 'The one on the server stays as it is. This becomes a separate workspace, and changes are not brought together.'
                : 'This cannot be undone. The one on the server stays, and so do copies in a folder you chose.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              variant={isRestore ? 'default' : 'destructive'}
              onClick={() => {
                if (asked) (isRestore ? onRestore : onDelete)(asked.moved);
                setAsked(undefined);
              }}
            >
              {isRestore ? 'Restore' : 'Delete for good'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
};
