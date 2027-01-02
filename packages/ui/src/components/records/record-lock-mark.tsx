import { Lock } from 'lucide-react';

/** Stands in front of the name of a locked row, on the same line. */
export const RecordLockMark = () => (
  <span title="Locked" className="mr-1 inline-block align-middle">
    <Lock aria-label="Locked" className="size-3.5 text-muted-foreground" />
  </span>
);
