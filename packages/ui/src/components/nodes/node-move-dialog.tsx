import { eq, useLiveQuery } from '@tanstack/react-db';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import {
  extractNodeRole,
  type SpaceMoveInput,
  type SpaceMoveShares,
} from '@colanode/core';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { LibraryHandoffDialog } from '@colanode/ui/components/libraries/library-handoff-dialog';
import { NodeMoveReview } from '@colanode/ui/components/nodes/node-move-review';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  applyMove,
  initialShares,
  previewMove,
  type NodeMovePreview,
  type NodeMoveRequest,
} from '@colanode/ui/lib/move-node';
import { serverWorkspace } from '@colanode/ui/lib/workspace-names';

/** Moves within this workspace, or from a library to a shared one. */
export const NodeMoveDialog = (props: {
  node: NodeMoveRequest['node'];
  onClose: () => void;
}) => {
  const [isLeaving, setIsLeaving] = useState(false);
  return isLeaving ? (
    <LibraryHandoffDialog {...props} />
  ) : (
    <MoveDialog {...props} onLeave={() => setIsLeaving(true)} />
  );
};

const MoveDialog = ({
  node,
  onClose,
  onLeave,
}: {
  node: NodeMoveRequest['node'];
  onClose: () => void;
  onLeave: () => void;
}) => {
  const { userId, groupRoles, collections } = useWorkspace();
  const hasServer = useHasServer();
  const root = collections.nodes.get(node.rootId);
  const [path, setPath] = useState([
    { id: node.rootId, name: root?.type === 'space' ? root.name : 'Space' },
  ]);
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [review, setReview] = useState<{
    candidate: SpaceMoveInput;
    preview: NodeMovePreview;
  }>();
  const [shares, setShares] = useState<SpaceMoveShares>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const destination = path[path.length - 1]!;
  const spaceId = path[0]!.id;
  const spaceQuery = useLiveQuery(
    (q) =>
      q
        .from({ nodes: collections.nodes })
        .where(({ nodes }) => eq(nodes.type, 'space')),
    [userId]
  );
  const isManaged = (id: string) => {
    const space = collections.nodes.get(id);
    return !!space && extractNodeRole(space, userId, groupRoles) === 'admin';
  };
  // Only someone who manages both Spaces can move between them, and only a
  // server does it.
  const otherSpaces =
    hasServer && isManaged(node.rootId)
      ? spaceQuery.data
          .flatMap((space) =>
            space.type === 'space' &&
            space.id !== node.rootId &&
            isManaged(space.id)
              ? [{ id: space.id, name: space.name || 'Untitled' }]
              : []
          )
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];
  const canLeave = useQuery({
    queryKey: ['library', 'has-server-app'],
    enabled: !hasServer,
    queryFn: async () => !!(await window.colanode.library?.findReceiver()),
  });
  const cursor = cursors[cursors.length - 1];
  const list = useQuery({
    queryKey: ['node-move-children', userId, node.id, destination.id, cursor],
    retry: false,
    gcTime: 0,
    queryFn: async () => {
      const response = await window.colanode.executeMutation({
        type: 'node.move',
        userId,
        action: 'list',
        nodeId: node.id,
        parentId: destination.id,
        cursor,
      });
      if (!response.success) throw new Error(response.error.message);
      if (response.output.action !== 'list')
        throw new Error('Could not load destinations.');
      return response.output.list;
    },
  });

  const clearReview = () => {
    setReview(undefined);
    setShares(undefined);
  };

  const changePath = (next: typeof path) => {
    setPath(next);
    setCursors([undefined]);
    clearReview();
    setError(undefined);
  };

  const prepare = async () => {
    if (!node.parentId) return;
    const candidate = {
      nodeId: node.id,
      originalParentId: node.parentId,
      parentId: destination.id,
    };
    setBusy(true);
    setError(undefined);
    clearReview();
    try {
      const preview = await previewMove(userId, candidate);
      setReview({ candidate, preview });
      setShares(initialShares(preview));
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Could not preview move.'
      );
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (!review || !shares) return;
    setBusy(true);
    setError(undefined);
    try {
      await applyMove(
        userId,
        review.candidate,
        review.preview.approval,
        shares
      );
      toast.success(`Moved to ${destination.name}.`);
      onClose();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Could not confirm move. Review the destination again.'
      );
      clearReview();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        className="max-h-[90dvh] overflow-auto"
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Move to…</DialogTitle>
          <DialogDescription>
            Move {node.name || 'this item'}. Its contents and links stay with
            it.
          </DialogDescription>
        </DialogHeader>
        {otherSpaces.length > 0 && (
          <label className="flex items-center gap-2 text-sm">
            Space
            <select
              className="min-w-0 flex-1 rounded border bg-background px-2 py-1"
              value={spaceId}
              disabled={busy}
              onChange={(event) => {
                const id = event.target.value;
                const space = otherSpaces.find((other) => other.id === id);
                changePath([
                  space ?? {
                    id: node.rootId,
                    name: root?.type === 'space' ? root.name : 'Space',
                  },
                ]);
              }}
            >
              <option value={node.rootId}>
                {root?.type === 'space' ? root.name : 'Space'} (current)
              </option>
              {otherSpaces.map((space) => (
                <option key={space.id} value={space.id}>
                  {space.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <nav
          aria-label="Move destination"
          className="flex flex-wrap items-center gap-1 text-sm"
        >
          {path.map((part, index) => (
            <div key={part.id} className="flex items-center gap-1">
              {index > 0 && <ChevronRight className="size-3" />}
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || index === path.length - 1}
                onClick={() => changePath(path.slice(0, index + 1))}
              >
                {part.name}
              </Button>
            </div>
          ))}
        </nav>
        {list.isPending && <p role="status">Loading destinations…</p>}
        {list.isError && (
          <div className="space-y-2">
            <p role="alert">Could not load destinations.</p>
            <Button variant="outline" onClick={() => void list.refetch()}>
              Try again
            </Button>
          </div>
        )}
        {list.data && (
          <>
            <ul className="max-h-48 overflow-auto rounded border">
              {list.data.items
                .filter(
                  (item) =>
                    (item.kind === 'page' || item.kind === 'folder') &&
                    item.id !== node.id
                )
                .map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      disabled={busy}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent"
                      onClick={() =>
                        changePath([
                          ...path,
                          { id: item.id, name: item.name || 'Untitled' },
                        ])
                      }
                    >
                      <Avatar
                        id={item.id}
                        name={item.name}
                        className="size-4 shrink-0"
                      />
                      <span className="flex-1 truncate">
                        {item.name || 'Untitled'}
                      </span>
                      <ChevronRight className="size-4" />
                    </button>
                  </li>
                ))}
            </ul>
            {(cursors.length > 1 || list.data.nextCursor) && (
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy || cursors.length === 1}
                  onClick={() => setCursors(cursors.slice(0, -1))}
                >
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy || !list.data.nextCursor}
                  onClick={() =>
                    setCursors([...cursors, list.data.nextCursor ?? undefined])
                  }
                >
                  Next
                </Button>
              </div>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        {review && (
          <NodeMoveReview
            preview={review.preview}
            shares={shares}
            onSharesChange={setShares}
            disabled={busy}
          />
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {canLeave.data && !review && (
            <Button
              variant="ghost"
              className="mr-auto"
              disabled={busy}
              onClick={onLeave}
            >
              {serverWorkspace.one}…
            </Button>
          )}
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          {review ? (
            <Button disabled={busy || !shares} onClick={() => void apply()}>
              {busy ? 'Moving…' : `Move to ${destination.name}`}
            </Button>
          ) : (
            <Button
              disabled={busy || !list.data || destination.id === node.parentId}
              onClick={() => void prepare()}
            >
              Review move here
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};
