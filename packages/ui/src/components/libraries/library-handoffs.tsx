import { useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import type {
  LibraryHandoffEnd,
  LibraryWorkspaceEnd,
} from '@colanode/client/services';
import { Button } from '@colanode/ui/components/ui/button';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { leaveNode } from '@colanode/ui/lib/leave-node';
import {
  type Handoff,
  useIsMoving,
} from '@colanode/ui/lib/library-handoff-state';
import {
  checkHandoffs,
  explainReceiver,
  explainWorkspaceEnd,
  handOverWorkspace,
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

const tellWorkspace = (end: LibraryWorkspaceEnd) => {
  // The first screen shows one that arrived.
  if (end.outcome === 'received') return;
  const isPlain = end.outcome === 'cancelled' && !end.reason;
  const options = isPlain ? {} : { duration: Infinity, closeButton: true };
  toast[isPlain ? 'info' : 'warning'](explainWorkspaceEnd(end), options);
};

/** Follows what is on its way to a server while a library is open. */
export const LibraryHandoffs = () => {
  const router = useRouter();
  const { userId, accountId, workspaceId } = useWorkspace();
  const isWaiting = useIsMoving();
  // One whose file could not be written. It is not tried again by itself.
  const failed = useRef<string | null>(null);

  useEffect(() => {
    let left = false;
    let isChecking = false;
    const fail = (id: string, error: unknown) => {
      failed.current = id;
      toast.error('This workspace could not be moved. Nothing was changed.', {
        description: error instanceof Error ? error.message : undefined,
        duration: Infinity,
        action: {
          label: 'Try again',
          onClick: () => {
            failed.current = null;
          },
        },
        cancel: {
          label: 'Cancel the move',
          onClick: () => void window.colanode.library!.cancelHandoff(id),
        },
      });
    };
    const check = async () => {
      if (isChecking) return;
      isChecking = true;
      try {
        const { ended, workspace, workspaceEnd } = await checkHandoffs();
        if (workspaceEnd) tellWorkspace(workspaceEnd);
        for (const end of ended) {
          tell(end);
          if (end.outcome === 'received' && !left)
            leaveNode(router, userId, end.nodeId);
        }
        if (workspace?.state === 'requested' && failed.current !== workspace.id)
          await handOverWorkspace(workspace, {
            userId,
            accountId,
            workspaceId,
          }).catch((error) => fail(workspace.id, error));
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
  }, [isWaiting, router, userId, accountId, workspaceId]);
  return null;
};

/** Says why this page cannot be changed, and offers to stop. */
export const LibraryHandoffNotice = ({ handoff }: { handoff: Handoff }) => {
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
        {handoff.origin === undefined
          ? `“${handoff.name || 'Untitled'}” is being moved to a ${serverWorkspace.inText}.`
          : `This workspace is being moved to ${handoff.origin ? new URL(handoff.origin).host : 'a server'}.`}{' '}
        It cannot be changed until that is done.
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
            const { ended, workspaceEnd } = await checkHandoffs();
            if (workspaceEnd) tellWorkspace(workspaceEnd);
            for (const end of ended) {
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
