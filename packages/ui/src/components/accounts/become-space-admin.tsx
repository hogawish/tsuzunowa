import { type FormEvent, useId, useState } from 'react';
import { toast } from 'sonner';

import { type AccessItem, becomeSpaceAdminReasonLimit } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { Label } from '@colanode/ui/components/ui/label';
import { Textarea } from '@colanode/ui/components/ui/textarea';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

/**
 * Lets a workspace owner make themselves administrator of a space. Its name
 * stays hidden until they are, so this names the space by its ID.
 */
export const BecomeSpaceAdmin = ({
  accountId,
  workspaceId,
  space,
  onDone,
}: {
  accountId: string;
  workspaceId: string;
  space: AccessItem;
  onDone: () => void;
}) => {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const reasonId = useId();
  const { mutate, isPending } = useMutation();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (isPending || !reason.trim()) return;
    setError('');
    mutate({
      input: {
        type: 'space.admin.become',
        accountId,
        workspaceId,
        spaceId: space.id,
        reason: reason.trim(),
      },
      onSuccess() {
        setOpen(false);
        setReason('');
        toast.success('You are now an administrator of this space.');
        onDone();
      },
      onError(cause) {
        setError(cause.message);
      },
    });
  };

  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        Become an administrator
      </Button>
      <Dialog open={open} onOpenChange={(next) => !isPending && setOpen(next)}>
        <DialogContent>
          <form className="space-y-4" onSubmit={submit}>
            <DialogHeader>
              <DialogTitle>Become an administrator of this space?</DialogTitle>
              <DialogDescription asChild>
                <div className="space-y-2">
                  <p className="break-all">
                    {space.name ?? `Name hidden · ${space.id}`}
                  </p>
                  <p>
                    You will see its name and open every page, database and file
                    in it. You can also change who has access.
                  </p>
                  <p>
                    This is recorded. Administrators of this space can see who
                    did it, when, and the reason you give here.
                  </p>
                </div>
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-2">
              <Label htmlFor={reasonId}>Reason</Label>
              <Textarea
                id={reasonId}
                required
                maxLength={becomeSpaceAdminReasonLimit}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            </div>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={isPending}
                onClick={() => setOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={isPending || !reason.trim()}>
                Become an administrator
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
};
