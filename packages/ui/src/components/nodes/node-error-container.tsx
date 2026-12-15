import { ErrorComponentProps } from '@tanstack/react-router';
import { BadgeAlert } from 'lucide-react';
import { useEffect, useRef } from 'react';

import { Button } from '@colanode/ui/components/ui/button';
import { SyncIndicator } from '@colanode/ui/components/ui/sync-indicator';
import { useRootsSyncing } from '@colanode/ui/hooks/use-roots-syncing';

// The router shows this when the node's screen fails to render. While a space
// is still being read from the server, the node it was looking for may simply
// not have arrived yet, so saying it was deleted would be a guess. The reader
// is offered the same look again instead of being sent to reload the page.
export const NodeErrorContainer = ({ reset }: Partial<ErrorComponentProps>) => {
  const syncing = useRootsSyncing();
  const wasSyncing = useRef(syncing);

  useEffect(() => {
    if (wasSyncing.current && !syncing) {
      reset?.();
    }
    wasSyncing.current = syncing;
  }, [syncing, reset]);

  if (syncing) {
    return (
      <div className="flex flex-col items-center justify-center h-full p-6 text-center gap-4">
        <SyncIndicator
          kind="loading"
          message="This content has not arrived on this device yet."
        />
        {reset && (
          <Button type="button" variant="outline" size="sm" onClick={reset}>
            Try again
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center justify-center h-full p-6 text-center">
      <BadgeAlert className="size-12 mb-4" />
      <h1 className="text-2xl font-semibold tracking-tight">Node error</h1>
      <p className="mt-2 text-sm font-medium text-muted-foreground">
        The node you are looking for does not exist. It may have been deleted or
        your access has been removed.
      </p>
    </div>
  );
};
