import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import type { LocalRecordNode } from '@colanode/client/types';
import { TableBulkActions } from '@colanode/ui/components/databases/tables/table-bulk-actions';
import { TableSelectionContext } from '@colanode/ui/components/databases/tables/table-selection';
import { TableViewEmptyPlaceholder } from '@colanode/ui/components/databases/tables/table-view-empty-placeholder';
import { TableViewHeader } from '@colanode/ui/components/databases/tables/table-view-header';
import { TableViewRecordCreateRow } from '@colanode/ui/components/databases/tables/table-view-record-create-row';
import { TableViewRow } from '@colanode/ui/components/databases/tables/table-view-row';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useOrderedRecordsQuery } from '@colanode/ui/hooks/use-ordered-records-query';
import { useRecordsQuery } from '@colanode/ui/hooks/use-records-query';
import { useRowsPerPage } from '@colanode/ui/hooks/use-rows-per-page';
import { cn } from '@colanode/ui/lib/utils';

/** A guard against a query that never reports the end. */
const READ_ALL_LIMIT = 1000;

/**
 * What the table has, and how to ask for more.
 *
 * It sits outside the frame the table scrolls in, so a wide table cannot
 * carry it off to the side, and it is drawn above the rows as well as below
 * them: rows are added above whatever follows them, so anything under a
 * growing table is pushed down out of reach as fast as it is approached.
 */
const TableReadingBar = ({
  loaded,
  savedOrder,
  lookedThrough,
  hasNextPage,
  readingAll,
  busy,
  onLoadMore,
  onReadToEnd,
  onStop,
  edge,
}: {
  loaded: number;
  savedOrder?: number;
  lookedThrough?: number;
  hasNextPage: boolean;
  readingAll: boolean;
  busy: boolean;
  onLoadMore: () => void;
  onReadToEnd: () => void;
  onStop: () => void;
  edge: 'top' | 'bottom';
}) => (
  <div
    role="status"
    className={cn(
      'flex flex-wrap items-center gap-2 px-2 py-1.5 text-sm text-muted-foreground',
      edge === 'top' ? 'border-b' : 'mt-2 border-t'
    )}
  >
    <span>
      {!hasNextPage
        ? `End of table · ${loaded} rows`
        : savedOrder
          ? // A saved row order carries one entry per record, and an entry
            // the filters rule out still takes a turn. Say so, or reading on
            // looks like nothing happening.
            `${loaded} rows · looked through ${lookedThrough} of ${savedOrder} in the saved order`
          : `${loaded} rows so far`}
    </span>
    {hasNextPage &&
      (readingAll ? (
        <button type="button" className="underline" onClick={onStop}>
          Stop reading
        </button>
      ) : (
        <>
          {/* Reading again before the page in hand has settled would skip
              over slots of the saved order. */}
          <button
            type="button"
            className="underline disabled:no-underline disabled:opacity-60"
            disabled={busy}
            onClick={onLoadMore}
          >
            Load more
          </button>
          <button
            type="button"
            className="underline disabled:no-underline disabled:opacity-60"
            disabled={busy}
            onClick={onReadToEnd}
          >
            {savedOrder
              ? `Read to the end (${savedOrder} in the saved order)`
              : 'Read to the end'}
          </button>
        </>
      ))}
  </div>
);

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
    <SortedTableBody key={key} rowsPerPage={rowsPerPage} />
  );
};

const SortedTableBody = ({ rowsPerPage }: { rowsPerPage: number }) => {
  const view = useDatabaseView();
  // Every page is the size the reader asked for. A table that reads more
  // than it was told to is the thing they notice first.
  const query = useRecordsQuery(view.filters, view.sorts, rowsPerPage);
  return <SelectableTableBody query={query} />;
};

const EMPTY_ORDER: readonly string[] = [];

const ManualTableBody = ({ rowsPerPage }: { rowsPerPage: number }) => {
  const view = useDatabaseView();
  const workspace = useWorkspace();
  const database = useDatabase();
  const order = view.manualRowOrder ?? EMPTY_ORDER;
  const [shown, setShown] = useState(rowsPerPage);
  const step = rowsPerPage;
  const query = useOrderedRecordsQuery(
    view.filters,
    view.sorts,
    order,
    shown,
    () => setShown((count) => Math.max(count, shown + step))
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
      savedOrder={order.length}
      lookedThrough={Math.min(shown, order.length)}
      readAll={
        shown < order.length
          ? // Past the saved order lie the records it never covered. The end
            // of the table is after those, not at the end of the order.
            () => setShown(order.length + step)
          : undefined
      }
      onReorder={database.canEdit && !database.isLocked ? reorder : undefined}
    />
  );
};

const SelectableTableBody = ({
  query,
  savedOrder,
  lookedThrough,
  readAll,
  onReorder,
}: {
  query: ReturnType<typeof useRecordsQuery>;
  savedOrder?: number;
  lookedThrough?: number;
  readAll?: () => void;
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
  const [readingAll, setReadingAll] = useState(false);
  const [pass, setPass] = useState(0);
  // Keeping this in a ref lets the effect below run off the query's state
  // alone. The function itself is made afresh on every render.
  const fetchRef = useRef(fetchNextPage);
  fetchRef.current = fetchNextPage;

  useEffect(() => {
    if (!readingAll) return;
    if (isError || pass > READ_ALL_LIMIT) {
      setReadingAll(false);
      return;
    }
    if (!isReady || isFetchingNextPage) return;
    if (!hasNextPage) {
      setReadingAll(false);
      return;
    }
    fetchRef.current();
    // A local query can answer without ever reporting itself as fetching,
    // so nothing else would bring this effect back for the next page.
    setPass((count) => count + 1);
  }, [readingAll, pass, isReady, isError, hasNextPage, isFetchingNextPage]);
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
      {hasNextPage && (
        <TableReadingBar
          edge="top"
          loaded={records.length}
          savedOrder={savedOrder}
          lookedThrough={lookedThrough}
          hasNextPage={hasNextPage}
          readingAll={readingAll}
          busy={!isReady || isFetchingNextPage}
          onLoadMore={fetchNextPage}
          onReadToEnd={() => {
            // A saved order can be jumped in one step, since its length is
            // known. Anything after it is read page by page like any other.
            readAll?.();
            setReadingAll(true);
          }}
          onStop={() => setReadingAll(false)}
        />
      )}
      <div className="mt-2 w-full min-w-full max-w-full overflow-auto pr-5">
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
        </div>
        <TableViewRecordCreateRow />
      </div>
      {/* Reading further is always a choice made here. The table reads the
          page it was asked for and then holds still. */}
      {!isError && (records.length > 0 || !!savedOrder) && (
        <TableReadingBar
          edge="bottom"
          loaded={records.length}
          savedOrder={savedOrder}
          lookedThrough={lookedThrough}
          hasNextPage={hasNextPage}
          readingAll={readingAll}
          busy={!isReady || isFetchingNextPage}
          onLoadMore={fetchNextPage}
          onReadToEnd={() => {
            readAll?.();
            setReadingAll(true);
          }}
          onStop={() => setReadingAll(false)}
        />
      )}
    </TableSelectionContext.Provider>
  );
};
