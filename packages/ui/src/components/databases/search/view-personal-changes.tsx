import { UserRound } from 'lucide-react';

import { Button } from '@colanode/ui/components/ui/button';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';

/**
 * Says that the filters or sorts on screen are this person's own, and lets
 * them go back to the shared view or, as an editor, change it for everyone.
 */
export const ViewPersonalChanges = () => {
  const database = useDatabase();
  const { personal, layout, manualSort } = useDatabaseView();
  // While they are being applied they already look like the shared view, and
  // the row stays until that is known to be saved.
  if (!personal || (!personal.isChanged && !personal.isApplying)) return null;

  const canEditViews = database.canEdit && !database.shared;
  const hasSavedOrder = layout === 'board' || manualSort;
  const notes = [
    personal.hasSharedMoved &&
      (personal.canApply
        ? 'Someone has changed the same settings in the shared view. Applying yours replaces theirs.'
        : 'Someone has changed the same settings in the shared view.'),
    canEditViews &&
      database.isLocked &&
      'The database is locked, so the shared view cannot be changed.',
    personal.canApply &&
      hasSavedOrder &&
      'To rearrange rows, apply or drop your changes first.',
  ].filter((note) => !!note);

  return (
    <div
      role="group"
      aria-label="Your own filters and sorts"
      data-export-exclude
      className="flex min-w-0 flex-wrap items-center gap-2 rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground"
    >
      <UserRound aria-hidden className="size-3.5 shrink-0" />
      <span role="status">
        Filtered or sorted by you. Others do not see this.
      </span>
      {notes.map((note) => (
        <span key={note as string}>{note}</span>
      ))}
      {personal.canApply && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-6 text-xs"
          disabled={personal.isApplying}
          onClick={() => void personal.apply()}
        >
          {personal.isApplying ? 'Applying…' : 'Apply to shared view'}
        </Button>
      )}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-6 text-xs"
        disabled={personal.isApplying}
        onClick={personal.discard}
      >
        Drop my changes
      </Button>
    </div>
  );
};
