import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';

import { AccountUnsentChanges } from '@colanode/client/queries';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@colanode/ui/components/ui/alert-dialog';
import { Button } from '@colanode/ui/components/ui/button';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? '' : 's'}`;

const describeUnsent = (unsent: AccountUnsentChanges) => {
  if (unsent.edits === 0 && unsent.files === 0) {
    return 'No unsent edits or files were found on this device.';
  }
  return `Not yet on the server: ${plural(unsent.edits, 'edit')} and ${plural(unsent.files, 'file')}. They will be lost.`;
};

const UnsentChanges = ({ accountId }: { accountId: string }) => {
  const query = useQuery(
    { type: 'account.unsent.changes', accountId },
    { gcTime: 0, retry: false }
  );

  return (
    <p role="status" className="text-sm font-medium">
      {query.isPending
        ? 'Checking for unsent edits…'
        : query.data
          ? describeUnsent(query.data)
          : 'Could not check for unsent edits. Assume some will be lost.'}
    </p>
  );
};

/** The way out when signing in again on the saved account cannot succeed. */
export const RemoveDeviceData = ({
  accountId,
  email,
}: {
  accountId: string;
  email: string;
}) => {
  const navigate = useNavigate();
  const { mutate, isPending } = useMutation();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (isPending) return;
        setError('');
        setOpen(next);
      }}
    >
      <AlertDialogTrigger asChild>
        <Button variant="link" className="h-auto p-0">
          Can&apos;t sign in? Remove this device&apos;s data
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove this device&apos;s data?</AlertDialogTitle>
          <AlertDialogDescription>
            Everything saved on this device for {email} is deleted, then you can
            sign in again. Edits that have not reached the server are lost for
            good. What is already on the server is not affected.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <UnsentChanges accountId={accountId} />
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
          <Button
            variant="destructive"
            disabled={isPending}
            onClick={() => {
              setError('');
              void mutate({
                input: {
                  type: 'account.logout',
                  accountId,
                  requireSignedOut: true,
                },
                onSuccess() {
                  void navigate({ to: '/auth/login', replace: true });
                },
                onError(error) {
                  setError(error.message);
                },
              });
            }}
          >
            {isPending ? 'Removing…' : 'Delete and sign in again'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
