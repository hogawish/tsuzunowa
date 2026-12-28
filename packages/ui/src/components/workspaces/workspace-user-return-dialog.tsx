import { useState } from 'react';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@colanode/ui/components/ui/alert-dialog';
import { useQuery } from '@colanode/ui/hooks/use-query';

interface WorkspaceUserReturnDialogProps {
  userId: string;
  targetUserId: string;
  name: string;
  roleName: string;
  onCancel: () => void;
  onConfirm: (restoreAccess: boolean) => void;
}

const count = (value: number, one: string, many: string) =>
  `${value} ${value === 1 ? one : many}`;

/** Asks what a removed member gets back when they return to the workspace. */
export const WorkspaceUserReturnDialog = ({
  userId,
  targetUserId,
  name,
  roleName,
  onCancel,
  onConfirm,
}: WorkspaceUserReturnDialogProps) => {
  const [restore, setRestore] = useState(false);
  const previous = useQuery(
    { type: 'user.previous-access', userId, targetUserId },
    { retry: false, gcTime: 0, staleTime: 0 }
  ).data;
  const orphaned = previous?.spacesWithoutOtherAdmin ?? 0;

  return (
    <AlertDialog open onOpenChange={onCancel}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Let {name} back in?</AlertDialogTitle>
          <AlertDialogDescription>
            They return as {roleName}. Agent keys they had before stay revoked.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <fieldset className="space-y-3 text-sm">
          <legend className="sr-only">Earlier access</legend>
          <label className="flex items-start gap-2">
            <input
              type="radio"
              name="earlier-access"
              className="mt-1"
              checked={!restore}
              onChange={() => setRestore(false)}
            />
            <span>
              <span className="block font-medium">Start fresh</span>
              <span className="text-muted-foreground">
                Their earlier access is removed for good. Share spaces and pages
                with them again as needed.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="radio"
              name="earlier-access"
              className="mt-1"
              checked={restore}
              onChange={() => setRestore(true)}
            />
            <span>
              <span className="block font-medium">Restore earlier access</span>
              <span className="text-muted-foreground">
                {previous
                  ? `${count(previous.spaces, 'space', 'spaces')}, ${count(previous.pages, 'shared page', 'shared pages')} and ${count(previous.groups, 'group', 'groups')}.`
                  : 'The spaces, shared pages and groups they had.'}
              </span>
            </span>
          </label>
          {orphaned > 0 && !restore && (
            <p role="alert" className="text-destructive">
              They are the only Space admin of{' '}
              {count(orphaned, 'space', 'spaces')}. Starting fresh leaves{' '}
              {orphaned === 1 ? 'that space' : 'those spaces'} without a Space
              admin.
            </p>
          )}
        </fieldset>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => onConfirm(restore)}>
            Let back in
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
