import { Lock, LockOpen } from 'lucide-react';
import type { ReactNode } from 'react';

import { Button } from '@colanode/ui/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { cn } from '@colanode/ui/lib/utils';

const look =
  'my-0.5 flex h-7 shrink-0 items-center gap-1 rounded-md border px-1.5 text-xs text-muted-foreground';

interface LockBadgeProps {
  /** What is locked, as in "This page is locked". */
  item: 'page' | 'database';
  /** For someone who can only read. */
  hint: string;
  canUnlock: boolean;
  onUnlock: () => void;
  /** What the lock holds back, and what it does not. */
  children: ReactNode;
}

/** Says that something is locked, and lets whoever can edit it unlock it. */
export const LockBadge = ({
  item,
  hint,
  canUnlock,
  onUnlock,
  children,
}: LockBadgeProps) => {
  const label = (
    <>
      <Lock aria-hidden className="size-3.5" />
      Locked
    </>
  );
  if (!canUnlock)
    return (
      <span data-export-exclude title={hint} className={look}>
        {label}
      </span>
    );

  return (
    <Popover>
      <PopoverTrigger
        data-export-exclude
        title={`This ${item} is locked`}
        className={cn(
          look,
          'cursor-pointer hover:bg-accent hover:text-foreground'
        )}
      >
        {label}
      </PopoverTrigger>
      <PopoverContent align="start" className="flex flex-col gap-3 p-3 text-sm">
        <p>{children}</p>
        <Button variant="outline" size="sm" onClick={onUnlock}>
          <LockOpen aria-hidden className="size-4" />
          Unlock {item}
        </Button>
      </PopoverContent>
    </Popover>
  );
};
