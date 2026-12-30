import { LockBadge } from '@colanode/ui/components/nodes/lock-badge';
import { useDatabase } from '@colanode/ui/contexts/database';

/** Says next to the tabs that the database is locked, and lets an editor unlock it. */
export const DatabaseLockBadge = () => {
  const database = useDatabase();
  if (!database.isLocked || database.shared) return null;

  return (
    <LockBadge
      item="database"
      hint="This database is locked. Its fields and views cannot be changed. You can still filter and sort for yourself."
      canUnlock={database.canEdit}
      onUnlock={database.toggleLock}
    >
      This database is locked. Its fields and views cannot be changed until it
      is unlocked. Records can still be added and edited, and you can still
      filter and sort for yourself.
    </LockBadge>
  );
};
