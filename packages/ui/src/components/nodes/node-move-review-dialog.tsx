import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { extractNodeRole, type SpaceMoveShares } from '@colanode/core';
import { NodeMoveReview } from '@colanode/ui/components/nodes/node-move-review';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { useApp } from '@colanode/ui/contexts/app';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  applyMove,
  initialShares,
  type NodeMoveOutcome,
  type NodeMoveRequest,
  previewMove,
  provideMoveReview,
} from '@colanode/ui/lib/move-node';
import { setPageReference } from '@colanode/ui/lib/page-references';

type Way = 'move' | 'reference';

const Review = ({
  request,
  onDone,
}: {
  request: NodeMoveRequest;
  onDone: (outcome: NodeMoveOutcome) => void;
}) => {
  const { userId, groupRoles, collections } = useWorkspace();
  const app = useApp();
  const { node, parentId, after } = request;
  const name = node.name || 'Untitled';
  const parent = collections.nodes.get(parentId);
  const parentName = (parent && 'name' in parent && parent.name) || 'Untitled';
  const space = parent && collections.nodes.get(parent.rootId);
  const spaceName = (space?.type === 'space' && space.name) || 'this Space';
  const isManaged = (id: string | undefined) => {
    const root = id && collections.nodes.get(id);
    return !!root && extractNodeRole(root, userId, groupRoles) === 'admin';
  };
  const asksHow = !!request.offersReference && space?.id !== node.rootId;
  const unavailable: Record<Way, string | null> = {
    move:
      asksHow && !(isManaged(node.rootId) && isManaged(space?.id))
        ? 'You need to manage both Spaces to move it.'
        : null,
    reference:
      node.type !== 'page'
        ? `Only a page can have a reference, not a ${node.type}.`
        : app.type !== 'web'
          ? 'References are only available in the web app.'
          : !isManaged(space?.id)
            ? `You need to manage ${spaceName} to put a reference there.`
            : space?.type === 'space' && space.pageReferences?.[node.id]
              ? `${spaceName} has a reference to it already.`
              : null,
  };
  const [way, setWay] = useState<Way>(
    asksHow && unavailable.move && !unavailable.reference ? 'reference' : 'move'
  );
  const [chosen, setShares] = useState<SpaceMoveShares>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const candidate = {
    nodeId: node.id,
    originalParentId: node.parentId ?? '',
    parentId,
    after,
  };
  const preview = useQuery({
    queryKey: ['node-move-review', userId, candidate],
    enabled: !unavailable.move,
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: () => previewMove(userId, candidate),
  });
  const reviewed = preview.isFetching ? undefined : preview.data;
  const shares = chosen ?? (reviewed && initialShares(reviewed));

  const move = async () => {
    if (!reviewed || !shares) return;
    setBusy(true);
    setError(undefined);
    try {
      await applyMove(userId, candidate, reviewed.approval, shares);
      toast.success(`Moved “${name}” to ${reviewed.to.at(-1)}.`);
      onDone('moved');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not move it.');
      setShares(undefined);
      setBusy(false);
      void preview.refetch();
    }
  };

  const putReference = async () => {
    if (!space) return;
    setBusy(true);
    setError(undefined);
    try {
      await setPageReference(collections.nodes, space.id, node.id, true)
        .isPersisted.promise;
      toast.success(`${spaceName} now has a reference to “${name}”.`);
      onDone('referenced');
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Could not put it there.'
      );
      setBusy(false);
    }
  };

  const problem =
    error ??
    (way === 'move' && !preview.isFetching ? preview.error?.message : null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onDone('cancelled');
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-auto">
        <DialogHeader>
          <DialogTitle className="break-words">
            {asksHow
              ? `Move or reference “${name}”?`
              : `Move “${name}” to ${parentName}?`}
          </DialogTitle>
          <DialogDescription>
            {asksHow
              ? `You dropped it in ${spaceName}, another Space.`
              : 'Nothing is moved until you confirm.'}
          </DialogDescription>
        </DialogHeader>
        {asksHow && (
          <fieldset className="space-y-2 text-sm" disabled={busy}>
            <legend className="sr-only">What to do</legend>
            {(
              [
                ['move', 'Move it', 'It leaves the place where it is now.'],
                [
                  'reference',
                  'Put a reference',
                  `It stays where it is. A link to it appears at the top level of ${spaceName}. Nobody gets access to it through the link.`,
                ],
              ] as const
            ).map(([value, label, text]) => (
              <label key={value} className="flex items-start gap-2">
                <input
                  type="radio"
                  name="node-move-way"
                  className="mt-1"
                  value={value}
                  checked={way === value && !unavailable[value]}
                  disabled={!!unavailable[value]}
                  onChange={() => {
                    setWay(value);
                    setError(undefined);
                  }}
                />
                <span>
                  <span className="font-medium">{label}</span>
                  <span className="block text-muted-foreground">
                    {unavailable[value] ?? text}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {way === 'move' && preview.isFetching && (
          <p role="status" className="text-sm">
            Checking what will change…
          </p>
        )}
        {way === 'move' && reviewed && (
          <NodeMoveReview
            preview={reviewed}
            shares={shares}
            onSharesChange={setShares}
            disabled={busy}
          />
        )}
        {problem && (
          <p role="alert" className="text-destructive text-sm">
            {problem}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => onDone('cancelled')}
          >
            Cancel
          </Button>
          {way === 'move' ? (
            <Button
              disabled={busy || !reviewed || !shares || !!unavailable.move}
              onClick={() => void move()}
            >
              {busy ? 'Moving…' : 'Move'}
            </Button>
          ) : (
            <Button
              disabled={busy || !!unavailable.reference}
              onClick={() => void putReference()}
            >
              Put a reference
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};

/** Asks before something is moved, wherever in the workspace that began. */
export const NodeMoveReviewDialog = () => {
  const [open, setOpen] = useState<{
    key: number;
    request: NodeMoveRequest;
    resolve: (outcome: NodeMoveOutcome) => void;
  } | null>(null);
  useEffect(() => {
    let current: ((outcome: NodeMoveOutcome) => void) | undefined;
    let key = 0;
    const stop = provideMoveReview((request) => {
      current?.('cancelled');
      return new Promise((resolve) => {
        current = resolve;
        key += 1;
        setOpen({ key, request, resolve });
      });
    });
    return () => {
      stop();
      current?.('cancelled');
    };
  }, []);
  if (!open) return null;
  return (
    <Review
      key={open.key}
      request={open.request}
      onDone={(outcome) => {
        open.resolve(outcome);
        setOpen(null);
      }}
    />
  );
};
