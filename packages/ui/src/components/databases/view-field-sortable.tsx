import { GripVertical } from 'lucide-react';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useDrag, useDrop } from 'react-dnd';

import { databaseRecordDragMime } from '@colanode/ui/lib/database-drag';
import { cn } from '@colanode/ui/lib/utils';

const dragType = 'database-view-field';
type Side = 'before' | 'after';

interface ViewFieldSortableProps {
  fieldId: string;
  canMove: boolean;
  onMove: (fieldId: string, anchorId: string, side: Side) => void;
  children: ReactNode;
}

/** A field in the settings of a view, which is dragged to its place. */
export const ViewFieldSortable = ({
  fieldId,
  canMove,
  onMove,
  children,
}: ViewFieldSortableProps) => {
  const row = useRef<HTMLDivElement | null>(null);
  const [side, setSide] = useState<Side>('before');

  const getSide = (y?: number): Side => {
    const bounds = row.current?.getBoundingClientRect();
    return bounds && y !== undefined && y > bounds.top + bounds.height / 2
      ? 'after'
      : 'before';
  };

  const [{ isDragging }, drag] = useDrag<
    { fieldId: string },
    object,
    { isDragging: boolean }
  >(
    () => ({
      type: dragType,
      item: { fieldId },
      canDrag: canMove,
      collect: (monitor) => ({ isDragging: monitor.isDragging() }),
    }),
    [fieldId, canMove]
  );
  const [{ isOver }, drop] = useDrop<
    { fieldId: string },
    object,
    { isOver: boolean }
  >(
    () => ({
      accept: dragType,
      canDrop: (item) => canMove && item.fieldId !== fieldId,
      hover: (_, monitor) => {
        if (monitor.canDrop()) setSide(getSide(monitor.getClientOffset()?.y));
      },
      drop: (item, monitor) => {
        onMove(item.fieldId, fieldId, getSide(monitor.getClientOffset()?.y));
        return {};
      },
      collect: (monitor) => ({
        isOver: monitor.isOver({ shallow: true }) && monitor.canDrop(),
      }),
    }),
    [fieldId, canMove, onMove]
  );

  const setRowRef = useCallback(
    (node: HTMLDivElement | null) => {
      row.current = node;
      drag(node);
      drop(node);
    },
    [drag, drop]
  );

  return (
    <div
      ref={setRowRef}
      data-view-field={fieldId}
      // Reaches over the gaps, so that there is no spot between two fields
      // where a drop is lost.
      className={cn(
        'relative -my-1 flex flex-row items-center py-1',
        isDragging && 'opacity-50'
      )}
      onDragStart={(event) =>
        // Tells the editor around an embedded database to leave this alone.
        event.dataTransfer.setData(databaseRecordDragMime, '1')
      }
    >
      {canMove && (
        <GripVertical
          aria-hidden
          className="size-4 shrink-0 cursor-grab text-muted-foreground"
        />
      )}
      <div className="min-w-0 flex-1">{children}</div>
      {isOver && (
        <div
          data-drop-side={side}
          className={cn(
            'pointer-events-none absolute inset-x-0 z-10 border-t-2 border-primary',
            side === 'after' ? '-bottom-px' : '-top-px'
          )}
        />
      )}
    </div>
  );
};
