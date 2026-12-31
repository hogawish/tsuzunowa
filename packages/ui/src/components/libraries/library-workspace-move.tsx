import { useState } from 'react';
import { toast } from 'sonner';

import { ReceiverMissing } from '@colanode/ui/components/libraries/library-handoff-dialog';
import { Button } from '@colanode/ui/components/ui/button';
import {
  useHandoffs,
  WHOLE_WORKSPACE,
} from '@colanode/ui/lib/library-handoff-state';
import { askToMoveWorkspace } from '@colanode/ui/lib/library-handoffs';
import type { LibraryReceiver } from '@colanode/ui/window';

/** The two ways to a server, and which of them somebody has to approve. */
export const LibraryWorkspaceMove = ({ onLeave }: { onLeave: () => void }) => {
  const [busy, setBusy] = useState(false);
  const [missing, setMissing] = useState<Exclude<
    LibraryReceiver,
    'ready'
  > | null>();
  const isMoving = useHandoffs().has(WHOLE_WORKSPACE);

  const start = async () => {
    setBusy(true);
    try {
      const receiver = await window.colanode.library!.findReceiver(true);
      if (receiver !== 'ready') {
        setMissing(receiver);
        return;
      }
      await askToMoveWorkspace();
      onLeave();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Something went wrong.'
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div>
        <p className="font-medium">One page</p>
        <p className="text-muted-foreground">
          Use <b>Move to…</b> in its menu. No administrator approval needed.
        </p>
      </div>
      <div className="space-y-1">
        <p className="font-medium">This whole workspace</p>
        <p className="text-muted-foreground">
          An administrator approves it first.
        </p>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || isMoving}
          onClick={() => void start()}
        >
          Move to a server…
        </Button>
      </div>
      {missing !== undefined && (
        <ReceiverMissing
          receiver={missing}
          onClose={() => setMissing(undefined)}
        />
      )}
    </>
  );
};
