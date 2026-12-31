import { type DragEvent, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import type {
  LocalDatabaseNode,
  LocalFolderNode,
  LocalNode,
  LocalPageNode,
} from '@colanode/client/types';
import { extractNodeRole } from '@colanode/core';
import { useApp } from '@colanode/ui/contexts/app';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { cycleReason, reviewMove } from '@colanode/ui/lib/move-node';
import { deviceWorkspace } from '@colanode/ui/lib/workspace-names';

const DRAG_TYPE = 'application/x-colanode-sidebar-node';
const HOLD_MS = 700;

// What is dragged can only be read from the event once it is dropped.
let dragged: LocalNode | null = null;

export const startSidebarDrag = (event: DragEvent, node: LocalNode) => {
  dragged = node;
  event.stopPropagation();
  event.dataTransfer.setData(DRAG_TYPE, node.id);
};

export const endSidebarDrag = () => {
  dragged = null;
};

const readDragged = (event: DragEvent) =>
  event.dataTransfer.types.includes(DRAG_TYPE) ? dragged : null;

export type SidebarPlace = {
  at: 'before' | 'after' | 'inside' | 'first';
  parentId: string;
  /** The sibling it follows, null for the first place, or 'last'. */
  after: string | null;
};

const canChangeParent = (
  node: LocalNode
): node is LocalPageNode | LocalDatabaseNode | LocalFolderNode =>
  node.type === 'page' || node.type === 'database' || node.type === 'folder';

/** Puts items where they are dropped, and knows why some cannot go there. */
export const useSidebarMove = () => {
  const { userId, groupRoles, collections } = useWorkspace();
  const isWeb = useApp().type === 'web';
  const hasServer = useHasServer();
  const manages = (spaceId: string) => {
    const space = collections.nodes.get(spaceId);
    return !!space && extractNodeRole(space, userId, groupRoles) === 'admin';
  };

  const findProblem = (node: LocalNode, parentId: string): string | null => {
    if (node.parentId === parentId)
      return manages(node.rootId)
        ? null
        : 'Only people who manage this Space can change the order.';
    if (!canChangeParent(node))
      return 'Only pages, databases and folders can be moved to another place.';
    if ('publicationId' in node && node.publicationId)
      return 'This item comes from a publication, so it stays where it is.';
    const parent = collections.nodes.get(parentId);
    if (!parent) return 'This place has not loaded yet.';
    let above: LocalNode | undefined = parent;
    const seen = new Set<string>();
    while (above && !seen.has(above.id)) {
      if (above.id === node.id) return cycleReason;
      seen.add(above.id);
      above = above.parentId
        ? collections.nodes.get(above.parentId)
        : undefined;
    }
    if (parent.rootId === node.rootId)
      return manages(node.rootId)
        ? null
        : 'Only people who manage this Space can move things in it.';
    if (!hasServer)
      return `In a ${deviceWorkspace.inText}, things can only be moved within their Space.`;
    if (!manages(parent.rootId))
      return 'You need to manage the other Space to move something there or to put a reference there.';
    // The dialog says which of the two is possible.
    return manages(node.rootId) || (isWeb && node.type === 'page')
      ? null
      : 'You need to manage both Spaces to move this.';
  };

  const reorder = async (
    node: LocalNode,
    after: string | null
  ): Promise<void> => {
    const result = await window.colanode.executeMutation({
      type: 'space.child.reorder',
      userId,
      spaceId: node.rootId,
      parentId: node.parentId ?? undefined,
      childId: node.id,
      after,
    });
    if (!result.success) throw new Error(result.error.message);
  };

  const drop = async (node: LocalNode, { parentId, after }: SidebarPlace) => {
    if (node.id === after) return;
    const problem = findProblem(node, parentId);
    if (problem) throw new Error(problem);
    if (node.parentId === parentId) return reorder(node, after);
    if (canChangeParent(node))
      await reviewMove({ node, parentId, after, offersReference: true });
  };

  return { manages, findProblem, reorder, drop };
};

// Rows lie inside one another, and entering an inner one leaves no outer one.
let clearMark: ((over: null) => void) | null = null;

type Over = { at: SidebarPlace['at']; problem: string | null };

/** Shows where an item would go, and moves it there when it is dropped. */
export const useSidebarDrop = (
  locate: (
    event: DragEvent<HTMLElement>,
    node: LocalNode
  ) => SidebarPlace | null
) => {
  const { findProblem, drop } = useSidebarMove();
  const [over, setOver] = useState<Over | null>(null);
  return {
    over,
    handlers: {
      onDragOver: (event: DragEvent<HTMLElement>) => {
        const node = readDragged(event);
        if (!node) return;
        event.stopPropagation();
        const place = locate(event, node);
        if (!place) return setOver(null);
        // Also where it cannot go, so that dropping it there says why.
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        const problem = findProblem(node, place.parentId);
        if (clearMark !== setOver) clearMark?.(null);
        clearMark = setOver;
        setOver((current) =>
          current?.at === place.at && current.problem === problem
            ? current
            : { at: place.at, problem }
        );
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          setOver(null);
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        const node = readDragged(event);
        if (!node) return;
        event.preventDefault();
        event.stopPropagation();
        setOver(null);
        endSidebarDrag();
        const place = locate(event, node);
        if (!place) return;
        drop(node, place).catch((error) =>
          toast.error(
            error instanceof Error ? error.message : 'Could not move this item.'
          )
        );
      },
    },
  };
};

const marks: Record<SidebarPlace['at'], string> = {
  before: 'top-0 right-0 left-0 border-t-2',
  after: 'top-7 right-0 left-0 border-t-2',
  // The first line below an open page.
  first: 'top-7 right-0 left-5 border-t-2',
  inside: 'inset-x-0 top-0 h-7 rounded-md border-2',
};

export const SidebarDropMark = ({ over }: { over: Over | null }) =>
  over && (
    <div
      data-drop={over.problem ? 'refused' : over.at}
      className={`pointer-events-none absolute z-10 ${marks[over.at]} ${
        over.problem
          ? 'border-destructive bg-destructive/10'
          : 'border-primary bg-primary/10'
      }`}
    />
  );

/** Runs again and again while something is held over an element. */
export const useDragHold = (run: () => void, enabled: boolean) => {
  const latest = useRef(run);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    latest.current = run;
  });
  const stop = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  useEffect(() => stop, []);
  return {
    onDragOver: (event: DragEvent) => {
      if (!enabled || !readDragged(event)) return stop();
      timer.current ??= setTimeout(() => {
        timer.current = undefined;
        latest.current();
      }, HOLD_MS);
    },
    onDragLeave: (event: DragEvent) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null))
        stop();
    },
    onDrop: stop,
  };
};
