import { usePacedMutations } from '@tanstack/react-db';
import {
  ArrowDownAz,
  ArrowDownZa,
  ArrowRightLeft,
  EyeOff,
  Filter,
  Trash2,
} from 'lucide-react';
import { Resizable } from 're-resizable';
import { Fragment, useCallback, useRef, useState } from 'react';
import { useDrag, useDrop } from 'react-dnd';

import { LocalNode, ViewField } from '@colanode/client/types';
import { getFieldKind, isConvertibleField, isFormula } from '@colanode/core';
import { CalculationDialog } from '@colanode/ui/components/databases/fields/calculation-dialog';
import { FieldDeleteDialog } from '@colanode/ui/components/databases/fields/field-delete-dialog';
import { FieldIcon } from '@colanode/ui/components/databases/fields/field-icon';
import { FieldRenameInput } from '@colanode/ui/components/databases/fields/field-rename-input';
import { FieldTypeDialog } from '@colanode/ui/components/databases/fields/field-type-dialog';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMoveViewField } from '@colanode/ui/hooks/use-move-view-field';
import { isFilterableField, isSortableField } from '@colanode/ui/lib/databases';
import { applyNodeTransaction } from '@colanode/ui/lib/nodes';
import { saveWhileTyping } from '@colanode/ui/lib/typing-saves';
import { cn } from '@colanode/ui/lib/utils';

interface TableViewFieldHeaderProps {
  viewField: ViewField;
}

export const TableViewFieldHeader = ({
  viewField,
}: TableViewFieldHeaderProps) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useDatabaseView();
  const hasServer = useHasServer();

  const [openPopover, setOpenPopover] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [showTypeDialog, setShowTypeDialog] = useState(false);
  const [showCalculation, setShowCalculation] = useState(false);

  const resize = usePacedMutations<number, LocalNode>({
    onMutate: (value) => {
      workspace.collections.nodes.update(view.id, (draft) => {
        if (draft.type !== 'database_view') {
          return;
        }

        const fieldId = viewField.field.id;
        const draftField = draft.fields?.[fieldId];
        if (draftField && draftField.width === value) {
          return;
        }

        if (draftField) {
          draftField.width = value;
          return;
        }

        draft.fields = {
          ...draft.fields,
          [fieldId]: {
            id: fieldId,
            width: value,
          },
        };
      });
    },
    mutationFn: async ({ transaction }) => {
      await applyNodeTransaction(workspace.userId, transaction);
    },
    strategy: saveWhileTyping(),
  });

  const hide = useCallback(() => {
    workspace.collections.nodes.update(view.id, (draft) => {
      if (draft.type !== 'database_view') {
        return;
      }

      const fieldId = viewField.field.id;
      const draftField = draft.fields?.[fieldId];
      if (draftField && draftField.display === false) {
        return;
      }

      if (draftField) {
        draftField.display = false;
        return;
      }

      draft.fields = {
        ...draft.fields,
        [fieldId]: {
          id: fieldId,
          display: false,
        },
      };
    });
  }, [view.id]);

  const move = useMoveViewField();

  const [, dragRef] = useDrag<ViewField>({
    type: 'table-field-header',
    item: viewField,
    canDrag: () => database.canEdit && !database.isLocked,
    end: (_item, monitor) => {
      const dropResult = monitor.getDropResult<{ after: string }>();
      if (!dropResult?.after) return;

      move(viewField.field.id, dropResult.after);
    },
    collect: (monitor) => ({
      isDragging: monitor.isDragging(),
    }),
  });

  const [dropMonitor, dropRef] = useDrop({
    accept: 'table-field-header',
    drop: () => ({
      after: viewField.field.id,
    }),
    collect: (monitor) => ({
      isOver: monitor.isOver(),
      canDrop: monitor.canDrop(),
    }),
  });

  const divRef = useRef<HTMLDivElement>(null);
  const dragDropRef = dragRef(dropRef(divRef));

  const canChange = database.canEdit && !database.isLocked;
  const canFilter = isFilterableField(viewField.field);
  const canSort = isSortableField(viewField.field);

  return (
    <Fragment>
      <Resizable
        defaultSize={{
          width: `${viewField.width}px`,
          height: '2rem',
        }}
        minWidth={100}
        maxWidth={500}
        size={{
          width: `${viewField.width}px`,
          height: '2rem',
        }}
        enable={{
          bottom: false,
          bottomLeft: false,
          bottomRight: false,
          left: false,
          right: database.canEdit && !database.isLocked,
          top: false,
          topLeft: false,
          topRight: false,
        }}
        handleClasses={{
          right: 'opacity-0 hover:opacity-100 bg-blue-300 dark:bg-blue-900',
        }}
        handleStyles={{
          right: {
            width: '3px',
            right: '-3px',
          },
        }}
        onResize={(_e, _direction, ref) => {
          const newWidth = ref.offsetWidth;
          resize(newWidth);
        }}
      >
        <Popover modal={true} open={openPopover} onOpenChange={setOpenPopover}>
          <PopoverTrigger asChild>
            <div
              className={cn(
                'flex h-8 w-full cursor-pointer flex-row items-center gap-1 p-1 text-sm hover:bg-accent',
                dropMonitor.isOver && dropMonitor.canDrop
                  ? 'border-r-2 border-blue-300 dark:border-blue-900'
                  : 'database-table-column-rule border-r'
              )}
              ref={dragDropRef as React.LegacyRef<HTMLDivElement>}
            >
              <FieldIcon
                type={getFieldKind(viewField.field)}
                className="size-4"
              />
              <p>{viewField.field.name}</p>
            </div>
          </PopoverTrigger>
          <PopoverContent className="ml-1 flex w-72 flex-col gap-1 p-2 text-sm">
            <FieldRenameInput field={viewField.field} />
            <Separator />
            {canSort && (
              <Fragment>
                <div
                  className="flex cursor-pointer flex-row items-center gap-2 p-1 hover:bg-accent rounded-sm"
                  onClick={() => {
                    view.initFieldSort(viewField.field.id, 'asc');
                    setOpenPopover(false);
                  }}
                >
                  <ArrowDownAz className="size-4" />
                  <span>Sort ascending</span>
                </div>

                <div
                  className="flex cursor-pointer flex-row items-center gap-2 p-1 hover:bg-accent rounded-sm"
                  onClick={() => {
                    view.initFieldSort(viewField.field.id, 'desc');
                    setOpenPopover(false);
                  }}
                >
                  <ArrowDownZa className="size-4" />
                  <span>Sort descending</span>
                </div>
              </Fragment>
            )}
            {canFilter && (
              <div
                className="flex cursor-pointer flex-row items-center gap-2 p-1 hover:bg-accent rounded-sm"
                onClick={() => {
                  view.initFieldFilter(viewField.field.id);
                  setOpenPopover(false);
                }}
              >
                <Filter className="size-4" />
                <span>Filter</span>
              </div>
            )}
            {canChange && <Separator />}
            {hasServer && canChange && isConvertibleField(viewField.field) && (
              <div
                className="flex cursor-pointer flex-row items-center gap-2 p-1 hover:bg-accent rounded-sm"
                onClick={() => {
                  setOpenPopover(false);
                  setShowTypeDialog(true);
                }}
              >
                <ArrowRightLeft className="size-4" />
                <span>Change type</span>
              </div>
            )}
            {viewField.field.type === 'rollup' && (
              <div
                className="flex cursor-pointer flex-row items-center gap-2 p-1 hover:bg-accent rounded-sm"
                onClick={() => {
                  setOpenPopover(false);
                  setShowCalculation(true);
                }}
              >
                <FieldIcon
                  type={getFieldKind(viewField.field)}
                  className="size-4"
                />
                <span>
                  {isFormula(viewField.field) ? 'Formula' : 'Rollup settings'}
                </span>
              </div>
            )}
            {canChange && (
              <div
                className="flex cursor-pointer flex-row items-center gap-2 p-1 hover:bg-accent rounded-sm"
                onClick={hide}
              >
                <EyeOff className="size-4" />
                <span>Hide in view</span>
              </div>
            )}
            {canChange && (
              <div
                className="flex cursor-pointer flex-row items-center gap-2 p-1 hover:bg-accent rounded-sm"
                onClick={() => {
                  setShowDeleteDialog(true);
                }}
              >
                <Trash2 className="size-4" />
                <span>Delete field</span>
              </div>
            )}
          </PopoverContent>
        </Popover>
      </Resizable>
      {showTypeDialog && (
        <FieldTypeDialog
          field={viewField.field}
          onClose={() => setShowTypeDialog(false)}
        />
      )}
      {showCalculation && viewField.field.type === 'rollup' && (
        <CalculationDialog
          field={viewField.field}
          onOpenChange={setShowCalculation}
        />
      )}
      {showDeleteDialog && (
        <FieldDeleteDialog
          id={viewField.field.id}
          open={showDeleteDialog}
          onOpenChange={setShowDeleteDialog}
        />
      )}
    </Fragment>
  );
};
