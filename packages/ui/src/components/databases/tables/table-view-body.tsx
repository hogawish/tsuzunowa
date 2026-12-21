import { useEffect, useRef, useState } from 'react';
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
import {
  laterRowsPerPage,
  useRowsPerPage,
} from '@colanode/ui/hooks/use-rows-per-page';

/**
 * How many pages a table reads on its own before it stops and waits. A table
 * that keeps reading while the reader scrolls never arrives anywhere: there
 * is always more under the cursor. After this it asks.
 */
const AUTO_PAGES_AFTER_FIRST = 3;

/** A guard against a query that never reports the end. */
const READ_ALL_LIMIT = 1000;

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
  // The first page is paid by every table on the page at once. Once the
  // reader is scrolling this one, they are reading it alone, so widen the
  // page rather than making them ask another forty times.
  const [pageSize, setPageSize] = useState(rowsPerPage);
  const later = laterRowsPerPage(rowsPerPage);
  const query = useRecordsQuery(view.filters, view.sorts, pageSize);
  const readMore = () => {
    if (pageSize < later) setPageSize(later);
    else query.fetchNextPage();
  };
  return (
    <SelectableTableBody
      query={{ ...query, fetchNextPage: readMore }}
      paginationKey={String(pageSize)}
    />
  );
};

const EMPTY_ORDER: readonly string[] = [];

const ManualTableBody = ({ rowsPerPage }: { rowsPerPage: number }) => {
  const view = useDatabaseView();
  const workspace = useWorkspace();
  const database = useDatabase();
  const order = view.manualRowOrder ?? EMPTY_ORDER;
  const [shown, setShown] = useState(rowsPerPage);
  const step = laterRowsPerPage(rowsPerPage);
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
      paginationKey={String(shown)}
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
  paginationKey,
  savedOrder,
  lookedThrough,
  readAll,
  onReorder,
}: {
  query: ReturnType<typeof useRecordsQuery>;
  paginationKey?: string;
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
  const [autoPages, setAutoPages] = useState(0);
  const [readingAll, setReadingAll] = useState(false);
  const [pass, setPass] = useState(0);
  const waiting = hasNextPage && autoPages >= AUTO_PAGES_AFTER_FIRST;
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
          skip={
            !isReady ||
            isError ||
            !hasNextPage ||
            isFetchingNextPage ||
            readingAll ||
            waiting
          }
          rootMargin="200px"
          onChange={(inView) => {
            if (
              inView &&
              isReady &&
              !isError &&
              hasNextPage &&
              !isFetchingNextPage &&
              !readingAll &&
              !waiting
            ) {
              setAutoPages((count) => count + 1);
              fetchNextPage();
            }
          }}
        ></InView>
        {/* A page that adds no rows is the moment this matters most, so it
            shows while a saved order is still being looked through too. */}
        {isReady && !isError && (records.length > 0 || !!savedOrder) && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-center gap-2 border-t p-3 text-sm text-muted-foreground"
          >
            {hasNextPage ? (
              <>
                <span>
                  {/* A saved row order carries one entry per record, and an
                      entry the filters rule out still takes a turn. Say so,
                      or reading on looks like nothing happening. */}
                  {savedOrder
                    ? `${records.length} rows · looked through ${lookedThrough} of ${savedOrder} in the saved order`
                    : `${records.length} rows so far`}
                </span>
                {readingAll ? (
                  <button
                    type="button"
                    className="underline"
                    onClick={() => setReadingAll(false)}
                  >
                    Stop reading
                  </button>
                ) : (
                  <>
                    {waiting && (
                      <button
                        type="button"
                        className="underline"
                        onClick={() => {
                          setAutoPages(0);
                          fetchNextPage();
                        }}
                      >
                        Load more
                      </button>
                    )}
                    <button
                      type="button"
                      className="underline"
                      onClick={() => {
                        // A saved order can be jumped in one step, since its
                        // length is known. Anything after it is read page by
                        // page like any other table.
                        readAll?.();
                        setReadingAll(true);
                      }}
                    >
                      {savedOrder
                        ? `Read to the end (${savedOrder} in the saved order)`
                        : 'Read to the end'}
                    </button>
                  </>
                )}
              </>
            ) : (
              <span>{`End of table · ${records.length} rows`}</span>
            )}
          </div>
        )}
      </div>
    </TableSelectionContext.Provider>
  );
};
