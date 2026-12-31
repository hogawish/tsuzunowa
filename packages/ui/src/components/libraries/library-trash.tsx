import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';

import type { LibraryTrashItem } from '@colanode/client/services';
import { formatDate, timeAgo } from '@colanode/core';
import { BreadcrumbItem } from '@colanode/ui/components/layouts/containers/breadcrumb-item';
import { Container } from '@colanode/ui/components/layouts/containers/container';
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
import { Separator } from '@colanode/ui/components/ui/separator';
import { defaultIcons } from '@colanode/ui/lib/assets';

const describe = ({ type, count }: LibraryTrashItem) => {
  const kind = type.replaceAll('_', ' ');
  return count > 1 ? `${kind} with ${count - 1} more inside` : kind;
};

/** What was deleted from the library, until it is removed for good. */
export const LibraryTrash = () => {
  const [busy, setBusy] = useState(false);
  // One item, or all of them, that a person is asked about.
  const [asked, setAsked] = useState<LibraryTrashItem | 'all'>();
  const items = useQuery({
    queryKey: ['library', 'trash'],
    queryFn: () => window.colanode.library!.listTrash(),
    gcTime: 0,
  });

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Something went wrong.'
      );
    } finally {
      await items.refetch();
      setBusy(false);
      setAsked(undefined);
    }
  };
  const restore = (item: LibraryTrashItem) =>
    run(async () => {
      const result = await window.colanode.library!.restoreFromTrash(item.id);
      if (result === 'restored') toast.success('Put back where it was');
      else if (result === 'parent_missing')
        toast.error(
          'What this was in has been deleted too. Put that back first.'
        );
      else toast.error('This is no longer in the trash.');
    });
  const remove = () =>
    run(() =>
      asked === 'all'
        ? window.colanode.library!.emptyTrash()
        : window.colanode.library!.deleteFromTrash(asked!.id)
    );

  return (
    <Container
      type="full"
      breadcrumb={
        <BreadcrumbItem id="trash" avatar={defaultIcons.storage} name="Trash" />
      }
    >
      <div className="max-w-4xl space-y-6">
        <div>
          <div className="flex items-center justify-between">
            <h2 className="text-2xl font-semibold tracking-tight">Trash</h2>
            <Button
              variant="outline"
              disabled={busy || !items.data?.length}
              onClick={() => setAsked('all')}
            >
              Empty trash…
            </Button>
          </div>
          <Separator className="mt-3" />
        </div>
        <p className="text-sm text-muted-foreground">
          What you delete is kept here for 30 days, and is then removed for
          good.
        </p>
        {items.isError && (
          <p role="alert" className="text-sm text-destructive">
            The trash could not be read.
          </p>
        )}
        {items.data?.length === 0 && (
          <p className="text-sm">The trash is empty.</p>
        )}
        {!!items.data?.length && (
          <ul className="divide-y rounded-md border">
            {items.data.map((item) => (
              <li key={item.id} className="flex items-center gap-4 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">
                    {item.name || 'Untitled'}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {describe(item)} · deleted {timeAgo(item.deletedAt)} · kept
                    until {formatDate(item.expiresAt)}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  aria-label={`Put back ${item.name || 'Untitled'}`}
                  onClick={() => void restore(item)}
                >
                  Put back
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  aria-label={`Delete ${item.name || 'Untitled'} for good`}
                  onClick={() => setAsked(item)}
                >
                  Delete for good…
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <AlertDialog
        open={!!asked}
        onOpenChange={(open) => {
          if (!open && !busy) setAsked(undefined);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {asked === 'all'
                ? 'Delete everything in the trash for good?'
                : `Delete ${asked?.name || 'this item'} for good?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              This cannot be undone. Attachments in it are removed from this
              device. An export or an earlier copy may still hold the text.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => void remove()}
            >
              Delete for good
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Container>
  );
};
