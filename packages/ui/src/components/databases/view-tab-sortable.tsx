import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useDrag, useDrop } from 'react-dnd';

import { useDatabase } from '@colanode/ui/contexts/database';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { databaseRecordDragMime } from '@colanode/ui/lib/database-drag';
import { cn } from '@colanode/ui/lib/utils';

const dragType = 'database-view-tab';
type ViewTabDrag = { viewId: string; databaseId: string; userId: string };
type Side = 'before' | 'after';

// The row of tabs is often longer than the page is wide. The browser repeats
// the event that ends up here for as long as the tab is held near an edge.
const scrollNearEdge = (row: HTMLElement, x: number) => {
  const { left, right } = row.getBoundingClientRect();
  if (x < left + 40) row.scrollLeft -= 12;
  else if (x > right - 40) row.scrollLeft += 12;
};

interface ViewTabSortableProps {
  viewId: string;
  isFirst: boolean;
  onMove: (viewId: string, anchorId: string, side: Side) => void;
  children: ReactNode;
}

export const ViewTabSortable = ({
  viewId,
  isFirst,
  onMove,
  children,
}: ViewTabSortableProps) => {
  const { userId } = useWorkspace();
  const { id: databaseId } = useDatabase();
  const tab = useRef<HTMLDivElement | null>(null);
  const [side, setSide] = useState<Side>('before');

  const getSide = (x?: number): Side => {
    const bounds = tab.current?.getBoundingClientRect();
    return bounds && x !== undefined && x > bounds.left + bounds.width / 2
      ? 'after'
      : 'before';
  };

  const [{ isDragging }, drag] = useDrag<
    ViewTabDrag,
    object,
    { isDragging: boolean }
  >(
    () => ({
      type: dragType,
      item: { viewId, databaseId, userId },
      collect: (monitor) => ({ isDragging: monitor.isDragging() }),
    }),
    [viewId, databaseId, userId]
  );
  const [{ isOver }, drop] = useDrop<ViewTabDrag, object, { isOver: boolean }>(
    () => ({
      accept: dragType,
      canDrop: (item) =>
        item.viewId !== viewId &&
        item.databaseId === databaseId &&
        item.userId === userId,
      hover: (item, monitor) => {
        const x = monitor.getClientOffset()?.x;
        const row = tab.current?.parentElement;
        if (row && x !== undefined && item.databaseId === databaseId)
          scrollNearEdge(row, x);
        if (monitor.canDrop()) setSide(getSide(x));
      },
      drop: (item, monitor) => {
        onMove(item.viewId, viewId, getSide(monitor.getClientOffset()?.x));
        return {};
      },
      collect: (monitor) => ({
        isOver: monitor.isOver({ shallow: true }) && monitor.canDrop(),
      }),
    }),
    [viewId, databaseId, userId, onMove]
  );

  const setTabRef = useCallback(
    (node: HTMLDivElement | null) => {
      tab.current = node;
      drag(node);
      drop(node);
    },
    [drag, drop]
  );

  return (
    <div
      ref={setTabRef}
      // Reaches over the gap to the next tab, so that there is no spot
      // between two tabs where a drop is lost.
      className={cn(
        'database-view-tab-sortable relative -mr-3 shrink-0 pr-3',
        isDragging && 'opacity-50'
      )}
      onDragStart={(event) =>
        // Tells the editor around an embedded database to leave this alone.
        event.dataTransfer.setData(databaseRecordDragMime, '1')
      }
    >
      {children}
      {isOver && (
        <div
          data-drop-side={side}
          className={cn(
            'pointer-events-none absolute inset-y-0 z-10 border-l-2 border-primary',
            side === 'after' ? 'right-1.5' : isFirst ? 'left-0' : '-left-1.5'
          )}
        />
      )}
    </div>
  );
};
