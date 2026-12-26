import { eq, useLiveQuery } from '@tanstack/react-db';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, Folder } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import type { NodeMoveCandidate } from '@colanode/client/mutations';
import type { LocalDatabaseNode, LocalPageNode } from '@colanode/client/types';
import {
  extractNodeRole,
  type NotionRepairFollowupResult,
  type SpaceMoveInput,
  type SpaceMovePreview,
  type SpaceMoveShares,
} from '@colanode/core';
import { SpaceMoveReview } from '@colanode/ui/components/nodes/space-move-review';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const nodeMoveReasons: Record<string, string> = {
  'inconsistent-ancestry':
    'The page hierarchy needs to be repaired before moving this item.',
  'different-space': 'Use “Move to…” to move this to another Space.',
  'unsupported-parent': 'Choose a Space, page or folder.',
  'same-space': 'This item is already in that Space. Review the move again.',
  cycle: 'An item cannot be moved into itself or one of its children.',
  'parent-changed': 'The current parent changed. Reopen Move to and try again.',
  'ancestry-changed': 'The hierarchy changed. Review the destination again.',
  'inherited-access-changes':
    'Moving here would change inherited access. Choose a destination with the same access.',
  'mixed-subtree-roots':
    'Some descendants belong to a different Space. This move is unavailable.',
};

export const NodeMoveDialog = ({
  node,
  onClose,
}: {
  node: LocalPageNode | LocalDatabaseNode;
  onClose: () => void;
}) => {
  const { userId, groupRoles, collections } = useWorkspace();
  const root = collections.nodes.get(node.rootId);
  const [path, setPath] = useState([
    { id: node.rootId, name: root?.type === 'space' ? root.name : 'Space' },
  ]);
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [preview, setPreview] = useState<NotionRepairFollowupResult>();
  const [candidate, setCandidate] = useState<NodeMoveCandidate>();
  const [spaceMove, setSpaceMove] = useState<{
    candidate: SpaceMoveInput;
    preview: Extract<SpaceMovePreview, { status: 'ready' }>;
  }>();
  const [shares, setShares] = useState<SpaceMoveShares>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const destination = path[path.length - 1]!;
  const spaceId = path[0]!.id;
  const isOtherSpace = spaceId !== node.rootId;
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
  // Only someone who manages both Spaces can move between them.
  const otherSpaces = isManaged(node.rootId)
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
    setPreview(undefined);
    setCandidate(undefined);
    setSpaceMove(undefined);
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
    const proposed: NodeMoveCandidate = {
      kind: 'parent',
      nodeId: node.id,
      originalParentId: node.parentId,
      parentId: destination.id,
    };
    setBusy(true);
    setError(undefined);
    setPreview(undefined);
    try {
      const response = await window.colanode.executeMutation({
        type: 'node.move',
        action: 'preview',
        userId,
        candidate: proposed,
      });
      if (!response.success) throw new Error(response.error.message);
      if (response.output.action !== 'preview')
        throw new Error('Could not preview move.');
      const result = response.output.result;
      if (result.status === 'already-applied') {
        toast.success('Already moved to this destination.');
        onClose();
      } else if (result.status === 'ready' && result.approval) {
        setCandidate(proposed);
        setPreview(result);
      } else {
        setError(
          nodeMoveReasons[String(result.details.reason)] ??
            'This destination is unavailable.'
        );
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Could not preview move.'
      );
    } finally {
      setBusy(false);
    }
  };

  const prepareSpaceMove = async () => {
    if (!node.parentId) return;
    const proposed: SpaceMoveInput = {
      nodeId: node.id,
      originalParentId: node.parentId,
      parentId: destination.id,
    };
    setBusy(true);
    setError(undefined);
    clearReview();
    try {
      const response = await window.colanode.executeMutation({
        type: 'node.move',
        action: 'preview-space',
        userId,
        candidate: proposed,
      });
      if (!response.success) throw new Error(response.error.message);
      if (response.output.action !== 'preview-space')
        throw new Error('Could not preview move.');
      const result = response.output.result;
      if (result.status === 'blocked') {
        setError(
          nodeMoveReasons[result.reason] ?? 'This destination is unavailable.'
        );
        return;
      }
      setSpaceMove({ candidate: proposed, preview: result });
      const { people, groups, invitations } = result.shares;
      // With nothing shared there is nothing to choose.
      if (people + groups + invitations === 0) setShares('keep');
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Could not preview move.'
      );
    } finally {
      setBusy(false);
    }
  };

  const applySpaceMove = async () => {
    if (!spaceMove || !shares) return;
    setBusy(true);
    setError(undefined);
    try {
      const response = await window.colanode.executeMutation({
        type: 'node.move',
        action: 'apply-space',
        userId,
        candidate: spaceMove.candidate,
        shares,
        approval: spaceMove.preview.approval,
      });
      if (!response.success) throw new Error(response.error.message);
      toast.success(`Moved to ${spaceMove.preview.toSpace}.`);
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

  const apply = async () => {
    if (!candidate || !preview?.approval) return;
    setBusy(true);
    setError(undefined);
    try {
      const response = await window.colanode.executeMutation({
        type: 'node.move',
        action: 'apply',
        userId,
        candidate,
        approval: preview.approval,
      });
      if (!response.success) throw new Error(response.error.message);
      if (
        response.output.action !== 'apply' ||
        !['applied', 'already-applied'].includes(response.output.result.status)
      )
        throw new Error('The move could not be confirmed.');
      toast.success('Moved successfully. Updating the sidebar…');
      onClose();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Could not confirm move. Review the destination again.'
      );
      setPreview(undefined);
      setCandidate(undefined);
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
                      <Folder className="size-4 shrink-0" />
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
        {preview && (
          <p role="status" className="text-sm">
            Ready to move {String(preview.details.subtreeCount ?? '')} item(s)
            to {destination.name}. Existing access will be preserved.
          </p>
        )}
        {spaceMove && (
          <SpaceMoveReview
            preview={spaceMove.preview}
            shares={shares}
            onSharesChange={setShares}
            disabled={busy}
          />
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          {spaceMove ? (
            <Button
              disabled={busy || !shares}
              onClick={() => void applySpaceMove()}
            >
              {busy ? 'Moving…' : `Move to ${spaceMove.preview.toSpace}`}
            </Button>
          ) : preview ? (
            <Button disabled={busy} onClick={() => void apply()}>
              Confirm move
            </Button>
          ) : (
            <Button
              disabled={busy || !list.data || destination.id === node.parentId}
              onClick={() =>
                void (isOtherSpace ? prepareSpaceMove() : prepare())
              }
            >
              Review move here
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};
