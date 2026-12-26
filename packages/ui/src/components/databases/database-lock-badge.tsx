import { Lock, LockOpen } from 'lucide-react';

import { Button } from '@colanode/ui/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { useDatabase } from '@colanode/ui/contexts/database';

const look =
  'my-0.5 flex h-7 shrink-0 items-center gap-1 rounded-md border px-1.5 text-xs text-muted-foreground';

/** Says next to the tabs that the database is locked, and lets an editor unlock it. */
export const DatabaseLockBadge = () => {
  const database = useDatabase();
  if (!database.isLocked || database.shared) return null;

  const label = (
    <>
      <Lock aria-hidden className="size-3.5" />
      Locked
    </>
  );
  if (!database.canEdit)
    return (
      <span
        data-export-exclude
        title="This database is locked. Its fields and views cannot be changed. You can still filter and sort for yourself."
        className={look}
      >
        {label}
      </span>
    );

  return (
    <Popover>
      <PopoverTrigger
        data-export-exclude
        title="This database is locked"
        className={`${look} cursor-pointer hover:bg-accent hover:text-foreground`}
      >
        {label}
      </PopoverTrigger>
      <PopoverContent align="start" className="flex flex-col gap-3 p-3 text-sm">
        <p>
          This database is locked. Its fields and views cannot be changed until
          it is unlocked. Records can still be added and edited, and you can
          still filter and sort for yourself.
        </p>
        <Button variant="outline" size="sm" onClick={database.toggleLock}>
          <LockOpen aria-hidden className="size-4" />
          Unlock database
        </Button>
      </PopoverContent>
    </Popover>
  );
};
