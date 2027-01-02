// Modified in the Tsuzunowa fork.
import { Lock } from 'lucide-react';
import { type ComponentProps, type KeyboardEvent, useRef } from 'react';
import { toast } from 'sonner';

import { LocalRecordNode } from '@colanode/client/types';
import { extractNodeRole } from '@colanode/core';
import { TableRowDragHandle } from '@colanode/ui/components/databases/tables/table-row-drag-handle';
import { useTableSelection } from '@colanode/ui/components/databases/tables/table-selection';
import { TableViewNameCell } from '@colanode/ui/components/databases/tables/table-view-name-cell';
import { KeptValueMark } from '@colanode/ui/components/records/kept-value-mark';
import { RecordFieldValue } from '@colanode/ui/components/records/record-field-value';
import { RecordProvider } from '@colanode/ui/components/records/record-provider';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@colanode/ui/components/ui/context-menu';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useRecord } from '@colanode/ui/contexts/record';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useDuplicateNode } from '@colanode/ui/hooks/use-duplicate-node';
import { useKeptValues } from '@colanode/ui/hooks/use-kept-values';
import { isInputMethodKey } from '@colanode/ui/lib/ime';
import { findKeptCell, findKeptTitle } from '@colanode/ui/lib/kept-values';
import { callerReportsUnsaved } from '@colanode/ui/lib/nodes';
import { cn } from '@colanode/ui/lib/utils';

interface TableViewRowProps {
  measure?: (element: HTMLDivElement | null) => void;
  index: number;
  record: LocalRecordNode;
  selectedIds?: string[];
  onReorder?: (
    recordIds: string[],
    anchorId: string,
    side: 'before' | 'after'
  ) => void;
}

const nameColumn = 'name';

/**
 * Enter ends typing in a cell and goes on in the same column of the next row.
 * On the last row it only ends typing. Shift+Enter is left to the box, where it
 * starts a new line in a text.
 */
const goToNextRow = (event: KeyboardEvent<HTMLDivElement>) => {
  const cell = event.currentTarget;
  const input = event.target;
  if (
    event.key !== 'Enter' ||
    event.shiftKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    isInputMethodKey(event.nativeEvent) ||
    !(
      input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement
    ) ||
    // A list opened from the cell is not in it, but its keys arrive here too.
    !cell.contains(input)
  )
    return;
  event.preventDefault();

  // Leaving the box can save the value and sort the rows anew, so the next
  // row is the one that was below while typing.
  const column = cell.dataset.column!;
  const next = cell
    .closest('.database-table-row')
    ?.nextElementSibling?.querySelector<HTMLElement>(
      `[data-column="${CSS.escape(column)}"]`
    );
  input.blur();
  if (column === nameColumn) {
    next?.querySelector<HTMLElement>('[data-edit-name]')?.click();
    return;
  }
  const nextInput = next?.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    'input, textarea'
  );
  nextInput?.focus();
  nextInput?.setSelectionRange(nextInput.value.length, nextInput.value.length);
};

/** Whether the person can edit is known inside the row. */
const RowKeptValueMark = (
  props: Omit<ComponentProps<typeof KeptValueMark>, 'canEdit'>
) => <KeptValueMark {...props} canEdit={useRecord().canEdit} />;

export const TableViewRow = ({
  measure,
  index,
  record,
  onReorder,
  selectedIds,
}: TableViewRowProps) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useDatabaseView();
  const role =
    extractNodeRole(record, workspace.userId, workspace.groupRoles) ??
    database.role;
  const selection = useTableSelection();
  const row = useRef<HTMLDivElement>(null);
  const duplicate = useDuplicateNode();
  const keptValues = useKeptValues(record.id, !database.shared);
  const keptTitle = findKeptTitle(keptValues, record);
  const canDuplicate = database.canCreateRecord && !record.publicationId;

  // A view that shows chosen rows only would leave the new row out.
  const showInView = (recordId: string) => {
    if (!view.recordIds) return;
    const transaction = workspace.collections.nodes.update(
      view.id,
      { metadata: callerReportsUnsaved },
      (draft) => {
        if (draft.type === 'database_view' && draft.recordIds)
          draft.recordIds = [...draft.recordIds, recordId];
      }
    );
    void transaction.isPersisted.promise.catch(() => {
      toast.error('Could not add the new record to the chosen rows.');
    });
  };

  return (
    <RecordProvider record={record} role={role}>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            ref={(element) => {
              row.current = element;
              measure?.(element);
            }}
            data-index={index}
            data-window-row={record.id}
            data-selected={selection.selected.has(record.id)}
            className={cn(
              'database-table-row relative has-[textarea:focus]:z-20 animate-fade-in flex flex-row gap-0.5 border-b data-[selected=true]:bg-accent/50',
              view.wrapCells ? 'items-stretch' : 'items-center'
            )}
          >
            {onReorder && (
              <TableRowDragHandle
                row={row}
                recordId={record.id}
                selectedIds={selectedIds}
                name={record.name || `row ${index + 1}`}
                onReorder={onReorder}
              />
            )}
            <span
              className="flex h-8 cursor-pointer items-center justify-center text-sm text-muted-foreground"
              style={{ width: '30px', minWidth: '30px' }}
            >
              <Checkbox
                aria-label={`Select ${record.name || `row ${index + 1}`}`}
                checked={selection.selected.has(record.id)}
                onClick={(event) => {
                  event.preventDefault();
                  selection.toggle(record, event.shiftKey);
                }}
              />
            </span>
            <div
              className={cn(
                'database-table-cell database-table-name-cell flex border-r overflow-hidden',
                view.wrapCells ? 'min-h-8' : 'h-8'
              )}
              style={{ width: `${view.nameWidth}px`, minWidth: '300px' }}
              data-column={nameColumn}
              onKeyDown={goToNextRow}
            >
              <div className="min-w-0 flex-1">
                <TableViewNameCell record={record} />
              </div>
              {record.locked && (
                <Lock
                  aria-label="Locked"
                  className="mx-1 size-3.5 shrink-0 self-center text-muted-foreground"
                />
              )}
              {keptTitle && (
                <RowKeptValueMark choice={keptTitle} className="mt-1.5 mr-1" />
              )}
            </div>
            {view.fields.map((field) => {
              const kept = findKeptCell(keptValues, record, field.field);
              return (
                <div
                  key={`row-${record.id}-${field.field.id}`}
                  className={cn(
                    'database-table-cell border-r p-1 overflow-hidden has-[textarea:focus]:z-20 has-[textarea:focus]:overflow-visible',
                    // In a high row each value starts at the top.
                    view.wrapCells
                      ? 'min-h-8 [&>.flex-wrap]:content-start [&>.flex-wrap]:items-start [&>.items-center]:items-start [&>.items-center]:pt-0.5'
                      : 'h-8',
                    kept && 'relative pr-6'
                  )}
                  style={{ width: `${field.width}px` }}
                  data-column={field.field.id}
                  onKeyDown={goToNextRow}
                >
                  <RecordFieldValue field={field.field} wrap={view.wrapCells} />
                  {kept && (
                    <RowKeptValueMark
                      choice={kept}
                      field={field.field}
                      className="absolute top-1.5 right-1"
                    />
                  )}
                </div>
              );
            })}
            <div className="w-8" />
          </div>
        </ContextMenuTrigger>
        {!database.shared && (
          <ContextMenuContent>
            <ContextMenuItem
              onSelect={() => selection.openAction(record, 'edit')}
            >
              Edit{' '}
              {selection.selected.has(record.id) ? 'selected rows' : 'this row'}
            </ContextMenuItem>
            <ContextMenuItem
              disabled={!canDuplicate}
              onSelect={() =>
                void duplicate(record, {
                  stay: true,
                  onCreated: (recordId) => {
                    showInView(recordId);
                    view.addNewRow?.(recordId);
                  },
                })
              }
            >
              Duplicate this row
            </ContextMenuItem>
            <ContextMenuItem
              onSelect={() => selection.openAction(record, 'delete')}
            >
              Delete{' '}
              {selection.selected.has(record.id) ? 'selected rows' : 'this row'}
            </ContextMenuItem>
          </ContextMenuContent>
        )}
      </ContextMenu>
    </RecordProvider>
  );
};
