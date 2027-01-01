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

/** Such as "2 edits and 1 file". Leaves out what there is none of. */
export const countUnsent = ({ edits, files, values }: AccountUnsentChanges) =>
  [
    edits && plural(edits, 'edit'),
    files && plural(files, 'file'),
    values && plural(values, 'value') + ' you had not chosen yet',
  ]
    .filter(Boolean)
    .join(', ');

const describeUnsent = (unsent: AccountUnsentChanges) => {
  const { edits, files, values } = unsent;
  return [
    edits || files
      ? `Not yet on the server: ${plural(edits, 'edit')} and ${plural(files, 'file')}. They will be lost.`
      : values
        ? ''
        : 'No unsent edits or files were found on this device.',
    values &&
      `Only on this device: ${plural(values, 'value')} you have not chosen yet. ${values === 1 ? 'It' : 'They'} will be lost.`,
  ]
    .filter(Boolean)
    .join(' ');
};

/** Says what a logout would lose, and counts again while it is open. */
export const UnsentChanges = ({
  accountId,
  onlyLosses = false,
}: {
  accountId: string;
  onlyLosses?: boolean;
}) => {
  const query = useQuery(
    { type: 'account.unsent.changes', accountId },
    { gcTime: 0, retry: false, refetchInterval: 2000 }
  );
  const { data } = query;
  if (
    onlyLosses &&
    (query.isPending || (data && !data.edits && !data.files && !data.values))
  )
    return null;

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
  isPrevious = false,
}: {
  accountId: string;
  email: string;
  /** It is from an earlier server, so signing in does not bring it back. */
  isPrevious?: boolean;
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
          {isPrevious
            ? 'Remove what this device saved'
            : "Can't sign in? Remove this device's data"}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove this device&apos;s data?</AlertDialogTitle>
          <AlertDialogDescription>
            Everything saved on this device for {email} is deleted
            {isPrevious ? '. ' : ', then you can sign in again. '}
            Edits that have not reached the server are lost for good. What is
            already on the server is not affected.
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
                  void navigate({
                    to: isPrevious ? '/' : '/auth/login',
                    replace: true,
                  });
                },
                onError(error) {
                  setError(error.message);
                },
              });
            }}
          >
            {isPending
              ? 'Removing…'
              : isPrevious
                ? 'Delete'
                : 'Delete and sign in again'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
