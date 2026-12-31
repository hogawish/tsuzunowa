import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { TsuzunowaNotes } from '@colanode/ui/components/pages/tsuzunowa-notes';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  explainReceiver,
  handOver,
  readForHandoff,
} from '@colanode/ui/lib/library-handoffs';
import type { TransferDraft } from '@colanode/ui/lib/transfer/collect';
import { formatMegabytes } from '@colanode/ui/lib/transfer/format';
import {
  countTransfer,
  describeCounts,
  summarizeNotes,
} from '@colanode/ui/lib/transfer/messages';
import { serverWorkspace } from '@colanode/ui/lib/workspace-names';
import type { LibraryReceiver } from '@colanode/ui/window';

/** Shows what would be moved to a shared workspace, and hands it over. */
export const LibraryHandoffDialog = (props: {
  node: { id: string; name?: string | null };
  onClose: () => void;
}) => {
  const { data: receiver, error } = useQuery({
    queryKey: ['library', 'receiver'],
    queryFn: () => window.colanode.library!.findReceiver(),
    gcTime: 0,
    // It changes in another app, which a person may be in right now.
    refetchInterval: ({ state }) => (state.data === 'ready' ? false : 2_000),
    refetchIntervalInBackground: true,
  });
  if (receiver === 'ready') return <HandOver {...props} />;
  if (receiver === undefined && !error) return null;
  return (
    <ReceiverMissing receiver={receiver ?? null} onClose={props.onClose} />
  );
};

/** Says why nothing can be moved yet, and what would help. */
export const ReceiverMissing = ({
  receiver,
  onClose,
}: {
  receiver: Exclude<LibraryReceiver, 'ready'> | null;
  onClose: () => void;
}) => {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Move to a {serverWorkspace.inText}</DialogTitle>
          <DialogDescription>
            {explainReceiver(receiver)} Nothing was changed here.
          </DialogDescription>
        </DialogHeader>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
          {receiver && (
            <Button
              onClick={() =>
                void window.colanode.library!.openServers().catch(() => {
                  toast.error('The list of servers could not be opened.');
                })
              }
            >
              Open the list of servers
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};

const HandOver = ({
  node,
  onClose,
}: {
  node: { id: string; name?: string | null };
  onClose: () => void;
}) => {
  const { userId, accountId, workspaceId } = useWorkspace();
  const [draft, setDraft] = useState<TransferDraft>();
  const [status, setStatus] = useState<string | null>('Reading…');
  const [error, setError] = useState<string>();
  const [moving, setMoving] = useState(false);
  const running = useRef<AbortController | null>(null);

  const run = async (
    work: (options: Parameters<typeof handOver>[1]) => Promise<void>
  ) => {
    const controller = new AbortController();
    running.current = controller;
    const { signal } = controller;
    setError(undefined);
    setStatus('Reading…');
    try {
      await work({
        userId,
        accountId,
        workspaceId,
        signal,
        onProgress: (message) => {
          if (!signal.aborted) setStatus(message);
        },
      });
    } catch (cause) {
      if (!signal.aborted)
        setError(
          cause instanceof Error ? cause.message : 'This could not be moved.'
        );
    } finally {
      if (!signal.aborted) {
        setStatus(null);
        setMoving(false);
      }
    }
  };

  useEffect(() => {
    void run(async (options) => {
      const read = await readForHandoff(node.id, options);
      if (!options.signal.aborted) setDraft(read);
    });
    return () => running.current?.abort();
    // Only the page decides what is read.
  }, [node.id]);

  const move = () => {
    setMoving(true);
    void run(async (options) => {
      await handOver(node.id, options);
      toast.info('Pick where to put it in the window of the server.');
      onClose();
    });
  };

  const names = new Map(
    draft?.manifest.nodes.map(({ id, name }) => [id, name])
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="max-h-[90dvh] overflow-auto"
        onPointerDownOutside={(event) => {
          if (moving) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Move to a {serverWorkspace.inText}</DialogTitle>
          <DialogDescription>
            {node.name || 'This item'} moves with everything inside it. You pick
            the place in the next step, and are shown there who will be able to
            read it.
          </DialogDescription>
        </DialogHeader>
        {draft && (
          <div className="space-y-2 text-sm">
            <p>
              {describeCounts(countTransfer(draft.manifest))}
              {draft.fileBytes > 0 && ` (${formatMegabytes(draft.fileBytes)})`}
            </p>
            <TsuzunowaNotes
              title="Not moved"
              notes={summarizeNotes(
                draft.manifest.notes.map(({ nodeId, ...note }) => ({
                  ...note,
                  item: nodeId && names.get(nodeId),
                }))
              )}
            />
            <p className="text-muted-foreground">
              Until all of it has arrived it stays here, and cannot be changed.
              Then it goes to the trash of this workspace, where it is kept for
              30 days.
            </p>
          </div>
        )}
        {status && <p role="status">{status}</p>}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!draft || !!status} onClick={move}>
            Continue
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
