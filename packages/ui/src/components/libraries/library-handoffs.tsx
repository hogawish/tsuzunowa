import { useRouter } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import type {
  LibraryHandoff,
  LibraryHandoffEnd,
} from '@colanode/client/services';
import { Button } from '@colanode/ui/components/ui/button';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { leaveNode } from '@colanode/ui/lib/leave-node';
import {
  checkHandoffs,
  explainReceiver,
  useHandoffs,
} from '@colanode/ui/lib/library-handoffs';
import { serverWorkspace } from '@colanode/ui/lib/workspace-names';

const CHECK_EVERY = 3_000;

const tell = ({ name, outcome, url, reason }: LibraryHandoffEnd) => {
  const title = `“${name || 'Untitled'}”`;
  const action = url && {
    label: 'Open',
    onClick: () => void window.colanode.openExternalUrl(url),
  };
  const options = { duration: Infinity, closeButton: true, action };
  if (outcome === 'received')
    toast.success(`${title} was moved. It is in the trash here.`, options);
  else if (outcome === 'cancelled' && reason)
    toast.warning(`${title} was not moved. You can change it here again.`, {
      ...options,
      description: explainReceiver(reason),
    });
  else if (outcome === 'cancelled')
    toast.info(`${title} was not moved. You can change it here again.`);
  else
    toast.warning(
      `${title} is in the shared workspace, but something did not add up. It was kept here too. Compare the two before you delete one.`,
      options
    );
};

/** Follows the pages on their way to a server while a library is open. */
export const LibraryHandoffs = () => {
  const router = useRouter();
  const { userId } = useWorkspace();
  const isWaiting = useHandoffs().size > 0;

  useEffect(() => {
    let left = false;
    let isChecking = false;
    const check = async () => {
      if (isChecking) return;
      isChecking = true;
      try {
        for (const end of await checkHandoffs()) {
          tell(end);
          if (end.outcome === 'received' && !left)
            leaveNode(router, userId, end.nodeId);
        }
      } catch (error) {
        console.error('Could not check the pages being moved.', error);
      } finally {
        isChecking = false;
      }
    };
    void check();
    const timer = isWaiting
      ? setInterval(() => void check(), CHECK_EVERY)
      : undefined;
    return () => {
      left = true;
      clearInterval(timer);
    };
  }, [isWaiting, router, userId]);
  return null;
};

/** Says why this page cannot be changed, and offers to stop. */
export const LibraryHandoffNotice = ({
  handoff,
}: {
  handoff: LibraryHandoff;
}) => {
  const router = useRouter();
  const { userId } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Something went wrong.'
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      role="status"
      className="mb-4 flex flex-wrap items-center gap-2 rounded border p-2 text-sm"
    >
      <p className="min-w-0 flex-1 text-muted-foreground">
        “{handoff.name || 'Untitled'}” is being moved to a{' '}
        {serverWorkspace.inText}. It cannot be changed until that is done.
      </p>
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() =>
          void run(() => window.colanode.library!.openServerApp(handoff.id))
        }
      >
        Show
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        onClick={() =>
          void run(async () => {
            await window.colanode.library!.cancelHandoff(handoff.id);
            for (const end of await checkHandoffs()) {
              tell(end);
              if (end.outcome === 'received')
                leaveNode(router, userId, end.nodeId);
            }
          })
        }
      >
        Cancel the move
      </Button>
    </div>
  );
};
