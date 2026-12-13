import { CircleAlert, Clock3, LoaderCircle, WifiOff } from 'lucide-react';

import { cn } from '@colanode/ui/lib/utils';

const icons = {
  loading: LoaderCircle,
  pending: Clock3,
  offline: WifiOff,
  failed: CircleAlert,
};

export type SyncIndicatorState = {
  kind: keyof typeof icons;
  message: string;
};

export const SyncIndicator = ({
  kind,
  message,
  compact = false,
  className,
}: SyncIndicatorState & { compact?: boolean; className?: string }) => {
  const Icon = icons[kind];
  return (
    <span
      role="status"
      title={compact ? message : undefined}
      className={cn(
        'inline-flex shrink-0 items-center gap-2 text-sm text-muted-foreground',
        kind === 'failed' && 'text-destructive',
        className
      )}
    >
      <Icon
        aria-hidden="true"
        className={cn(
          'size-3.5',
          kind === 'loading' && 'motion-safe:animate-spin'
        )}
      />
      <span className={compact ? 'sr-only' : undefined}>{message}</span>
    </span>
  );
};
