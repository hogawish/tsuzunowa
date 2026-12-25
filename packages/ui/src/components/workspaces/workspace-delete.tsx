import { useId, useState } from 'react';
import { toast } from 'sonner';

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
import { Input } from '@colanode/ui/components/ui/input';
import { Spinner } from '@colanode/ui/components/ui/spinner';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

interface WorkspaceDeleteProps {
  name: string;
}

export const WorkspaceDelete = ({ name }: WorkspaceDeleteProps) => {
  const workspace = useWorkspace();
  const { mutate, isPending } = useMutation();

  const inputId = useId();
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [typedName, setTypedName] = useState('');
  const isConfirmed = typedName.trim() === name.trim();

  return (
    <>
      <div className="flex items-center justify-between gap-6">
        <div className="flex-1 space-y-1">
          <h3 className="font-semibold">Delete workspace</h3>
          <p className="text-sm text-muted-foreground">
            Once you delete a workspace, there is no going back. Please be
            certain.
          </p>
        </div>
        <div className="shrink-0">
          <Button
            variant="destructive"
            onClick={() => {
              setTypedName('');
              setShowDeleteModal(true);
            }}
            className="w-20"
          >
            Delete
          </Button>
        </div>
      </div>
      <AlertDialog open={showDeleteModal} onOpenChange={setShowDeleteModal}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Are you sure you want delete this workspace?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This action cannot be undone. This workspace will no longer be
              accessible by you or other users that are part of it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2">
            <label htmlFor={inputId} className="block text-sm">
              Type{' '}
              <strong className="font-semibold whitespace-pre-wrap [overflow-wrap:anywhere]">
                {name.trim()}
              </strong>{' '}
              to confirm.
            </label>
            <Input
              id={inputId}
              value={typedName}
              onChange={(event) => setTypedName(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={isPending || !isConfirmed}
              onClick={() => {
                mutate({
                  input: {
                    type: 'workspace.delete',
                    userId: workspace.userId,
                  },
                  onSuccess() {
                    setShowDeleteModal(false);
                    toast.success('Workspace was deleted successfully');
                  },
                  onError(error) {
                    toast.error(error.message);
                  },
                });
              }}
            >
              {isPending && <Spinner className="mr-1" />}
              Delete
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
