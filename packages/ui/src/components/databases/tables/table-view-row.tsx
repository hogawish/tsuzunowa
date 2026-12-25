// Modified in the Tsuzunowa fork.
import { useRef } from 'react';
import { toast } from 'sonner';

import { LocalRecordNode } from '@colanode/client/types';
import { extractNodeRole } from '@colanode/core';
import { TableRowDragHandle } from '@colanode/ui/components/databases/tables/table-row-drag-handle';
import { useTableSelection } from '@colanode/ui/components/databases/tables/table-selection';
import { TableViewNameCell } from '@colanode/ui/components/databases/tables/table-view-name-cell';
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
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useDuplicateNode } from '@colanode/ui/hooks/use-duplicate-node';
import { callerReportsUnsaved } from '@colanode/ui/lib/nodes';

interface TableViewRowProps {
  index: number;
  record: LocalRecordNode;
  selectedIds?: string[];
  onReorder?: (
    recordIds: string[],
    anchorId: string,
    side: 'before' | 'after'
  ) => void;
}

export const TableViewRow = ({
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
            ref={row}
            data-selected={selection.selected.has(record.id)}
            className="database-table-row relative animate-fade-in flex flex-row items-center gap-0.5 border-b data-[selected=true]:bg-accent/50"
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
              className="flex cursor-pointer items-center justify-center text-sm text-muted-foreground"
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
              className="database-table-cell database-table-name-cell h-8 border-r overflow-hidden"
              style={{ width: `${view.nameWidth}px`, minWidth: '300px' }}
            >
              <TableViewNameCell record={record} />
            </div>
            {view.fields.map((field) => {
              return (
                <div
                  key={`row-${record.id}-${field.field.id}`}
                  className="database-table-cell h-8 border-r p-1 overflow-hidden"
                  style={{ width: `${field.width}px` }}
                >
                  <RecordFieldValue field={field.field} />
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
              onSelect={() => void duplicate(record, showInView)}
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
