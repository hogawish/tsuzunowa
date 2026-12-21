import { useRef, useState } from 'react';
import { InView } from 'react-intersection-observer';
import { toast } from 'sonner';

import type { LocalRecordNode } from '@colanode/client/types';
import { TableBulkActions } from '@colanode/ui/components/databases/tables/table-bulk-actions';
import { TableSelectionContext } from '@colanode/ui/components/databases/tables/table-selection';
import { TableViewEmptyPlaceholder } from '@colanode/ui/components/databases/tables/table-view-empty-placeholder';
import { TableViewHeader } from '@colanode/ui/components/databases/tables/table-view-header';
import { TableViewRow } from '@colanode/ui/components/databases/tables/table-view-row';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useOrderedRecordsQuery } from '@colanode/ui/hooks/use-ordered-records-query';
import { useRecordsQuery } from '@colanode/ui/hooks/use-records-query';
import { useRowsPerPage } from '@colanode/ui/hooks/use-rows-per-page';

export const TableViewBody = () => {
  const view = useDatabaseView();
  const rowsPerPage = useRowsPerPage();
  const key = JSON.stringify([
    view.id,
    view.filters,
    view.sorts,
    view.recordIds,
    rowsPerPage,
  ]);
  return view.manualSort ? (
    <ManualTableBody key={key} rowsPerPage={rowsPerPage} />
  ) : (
    <SortedTableBody key={key} />
  );
};

const SortedTableBody = () => {
  const view = useDatabaseView();
  const query = useRecordsQuery(view.filters, view.sorts);
  return <SelectableTableBody query={query} />;
};

const EMPTY_ORDER: readonly string[] = [];

const ManualTableBody = ({ rowsPerPage }: { rowsPerPage: number }) => {
  const view = useDatabaseView();
  const workspace = useWorkspace();
  const database = useDatabase();
  const order = view.manualRowOrder ?? EMPTY_ORDER;
  const [shown, setShown] = useState(rowsPerPage);
  const query = useOrderedRecordsQuery(
    view.filters,
    view.sorts,
    order,
    shown,
    () => setShown((count) => Math.max(count, shown + rowsPerPage))
  );
  const records = query.data;
  const reorder = async (
    recordIds: string[],
    anchorId: string,
    side: 'before' | 'after'
  ) => {
    try {
      const result = await window.colanode.executeMutation({
        type: 'table.order.update',
        action: 'reorder',
        userId: workspace.userId,
        databaseId: database.id,
        viewId: view.id,
        visibleIds: records.map((record) => record.id),
        recordId: recordIds[0]!,
        ...(recordIds.length > 1 && { recordIds }),
        anchorId,
        side,
      });
      if (!result.success) throw new Error(result.error.message);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Could not save the row order.'
      );
    }
  };
  return (
    <SelectableTableBody
      query={query}
      paginationKey={String(shown)}
      onReorder={database.canEdit && !database.isLocked ? reorder : undefined}
    />
  );
};

const SelectableTableBody = ({
  query,
  paginationKey,
  onReorder,
}: {
  query: ReturnType<typeof useRecordsQuery>;
  paginationKey?: string;
  onReorder?: (
    recordIds: string[],
    anchorId: string,
    side: 'before' | 'after'
  ) => void;
}) => {
  const {
    data,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isReady,
    isError,
  } = query;
  const records = data;
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [request, setRequest] = useState<{
    action: 'edit' | 'delete';
    serial: number;
  } | null>(null);
  const anchor = useRef<string | null>(null);
  const selectedRecords = records.filter((record) => selected.has(record.id));
  const selectedIds = selectedRecords.map((record) => record.id);
  const toggle = (record: LocalRecordNode, shift = false) => {
    const start = records.findIndex((item) => item.id === anchor.current);
    const end = records.findIndex((item) => item.id === record.id);
    setSelected((current) => {
      const next = new Set(current);
      if (shift && start >= 0 && end >= 0) {
        for (const item of records.slice(
          Math.min(start, end),
          Math.max(start, end) + 1
        ))
          next.add(item.id);
      } else if (next.has(record.id)) next.delete(record.id);
      else next.add(record.id);
      return next;
    });
    anchor.current = record.id;
  };

  return (
    <TableSelectionContext.Provider
      value={{
        selected,
        toggle,
        openAction: (record, action) => {
          if (!selected.has(record.id)) setSelected(new Set([record.id]));
          setRequest((previous) => ({
            action,
            serial: (previous?.serial ?? 0) + 1,
          }));
        },
      }}
    >
      <TableBulkActions
        records={selectedRecords}
        request={request}
        clearSelection={(completed) =>
          setSelected((current) =>
            completed
              ? new Set([...current].filter((id) => !completed.has(id)))
              : new Set()
          )
        }
      />
      <TableViewHeader
        showDragHandle={!!onReorder}
        selection={
          <Checkbox
            aria-label="Select loaded rows"
            checked={
              records.length > 0 && selectedRecords.length === records.length
                ? true
                : selectedRecords.length > 0
                  ? 'indeterminate'
                  : false
            }
            disabled={records.length === 0}
            onCheckedChange={(checked) =>
              setSelected(
                checked
                  ? new Set(records.map((record) => record.id))
                  : new Set()
              )
            }
          />
        }
      />
      <div className="border-t">
        {isError ? (
          <p role="alert" className="p-4 text-sm text-muted-foreground">
            Could not load records.
          </p>
        ) : !isReady || (records.length === 0 && hasNextPage) ? (
          <p role="status" className="p-4 text-sm text-muted-foreground">
            Loading records…
          </p>
        ) : records.length === 0 ? (
          <TableViewEmptyPlaceholder />
        ) : null}
        {records.map((record, index) => (
          <TableViewRow
            key={record.id}
            index={index}
            record={record}
            onReorder={onReorder}
            selectedIds={selected.has(record.id) ? selectedIds : undefined}
          />
        ))}
        <InView
          // A filtered page can add zero visible rows. Re-observe after
          // consuming a saved-order page, even if the sentinel never left
          // the viewport. Wait for the query to settle before observing.
          key={paginationKey}
          skip={!isReady || isError || !hasNextPage || isFetchingNextPage}
          rootMargin="200px"
          onChange={(inView) => {
            if (
              inView &&
              isReady &&
              !isError &&
              hasNextPage &&
              !isFetchingNextPage
            ) {
              fetchNextPage();
            }
          }}
        ></InView>
      </div>
    </TableSelectionContext.Provider>
  );
};
