// Modified in the Tsuzunowa fork.
import { inArray, useLiveQuery } from '@tanstack/react-db';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

import type { MatchingRecord } from '@colanode/client/queries';
import type { LocalRecordNode } from '@colanode/client/types';
import { TABLE_ROW_HEIGHT } from '@colanode/ui/components/databases/database-frame';
import { TableBulkActions } from '@colanode/ui/components/databases/tables/table-bulk-actions';
import { TableSelectionContext } from '@colanode/ui/components/databases/tables/table-selection';
import { TableViewEmptyPlaceholder } from '@colanode/ui/components/databases/tables/table-view-empty-placeholder';
import { TableViewHeader } from '@colanode/ui/components/databases/tables/table-view-header';
import { TableViewRecordCreateRow } from '@colanode/ui/components/databases/tables/table-view-record-create-row';
import { TableViewRow } from '@colanode/ui/components/databases/tables/table-view-row';
import { useTableWindow } from '@colanode/ui/components/databases/tables/table-window';
import { useTablePages } from '@colanode/ui/components/databases/tables/use-table-pages';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useDatabaseViews } from '@colanode/ui/contexts/database-views';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMatchingRows } from '@colanode/ui/hooks/use-matching-rows';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';
import {
  orderWithin,
  useOrderedRecordsQuery,
} from '@colanode/ui/hooks/use-ordered-records-query';
import { useRecordsAhead } from '@colanode/ui/hooks/use-records-ahead';
import { useRecordsQuery } from '@colanode/ui/hooks/use-records-query';
import { useRowClipboard } from '@colanode/ui/hooks/use-row-clipboard';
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
  syncing,
  readingAll,
  paused,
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
  syncing: boolean;
  readingAll: boolean;
  paused: boolean;
  busy: boolean;
  onLoadMore: () => void;
  onReadToEnd: () => void;
  onStop: () => void;
  edge: 'top' | 'bottom';
}) => (
  <div
    role="status"
    className={cn(
      'database-table-reading-bar flex flex-wrap items-center gap-2 px-2 py-1.5 text-sm text-muted-foreground',
      edge === 'top' ? 'border-b' : 'mt-2 border-t'
    )}
  >
    <span>
      {busy
        ? `${loaded} rows · Reading…`
        : syncing
          ? // Not a total: more can still be on the way.
            loaded > 0
            ? `${loaded} rows so far · Syncing workspace…`
            : 'Syncing workspace…'
          : !hasNextPage
            ? edge === 'bottom'
              ? `End of table · ${loaded} rows`
              : `${loaded} rows`
            : savedOrder
              ? // A saved row order carries one entry per record, and an entry
                // the filters rule out still takes a turn. Say so, or reading on
                // looks like nothing happening.
                `${loaded} rows · looked through ${lookedThrough} of ${savedOrder} in the saved order`
              : `${loaded} rows so far`}
    </span>
    {paused && hasNextPage && (
      <span>Reading paused. Choose Read to the end to continue.</span>
    )}
    {readingAll ? (
      <button type="button" className="underline" onClick={onStop}>
        Stop reading
      </button>
    ) : hasNextPage ? (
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
    ) : syncing ? (
      <button
        type="button"
        className="underline"
        disabled={busy}
        onClick={onReadToEnd}
      >
        Read to the end
      </button>
    ) : null}
  </div>
);

export const TableViewBody = () => {
  const view = useDatabaseView();
  const rowsPerPage = useRowsPerPage();
  const key = JSON.stringify([
    view.id,
    view.keyword,
    view.filters,
    view.sorts,
    view.recordIds,
    rowsPerPage,
  ]);
  return view.manualSort && !view.keyword ? (
    <ManualTableBody key={key} rowsPerPage={rowsPerPage} />
  ) : (
    <SortedTableBody key={key} rowsPerPage={rowsPerPage} />
  );
};

const SortedTableBody = ({ rowsPerPage }: { rowsPerPage: number }) => {
  const view = useDatabaseView();
  const shared = useDatabase().shared;
  const canPage = !!useWorkspace().collections?.nodes?.utils?.hold && !shared;
  const [shown, setShown] = useState(rowsPerPage);
  const expanded = canPage && shown > rowsPerPage;
  const expand = () => setShown(shown + rowsPerPage);
  // Every page is the size the reader asked for. A table that reads more
  // than it was told to is the thing they notice first.
  const first = useRecordsQuery(
    view.filters,
    view.sorts,
    rowsPerPage,
    undefined,
    view.manualSort ? view.manualRowOrder : undefined,
    !expanded
  );
  const query = useTablePages(
    !canPage ? first : { ...first, fetchNextPage: expand },
    EMPTY_ORDER,
    shown,
    expand,
    expanded
  );
  return <SelectableTableBody query={query} />;
};

const EMPTY_ORDER: readonly string[] = [];

const ManualTableBody = ({ rowsPerPage }: { rowsPerPage: number }) => {
  const view = useDatabaseView();
  const workspace = useWorkspace();
  const database = useDatabase();
  const order = useMemo(
    () => orderWithin(view.manualRowOrder ?? EMPTY_ORDER, view.recordIds),
    [view.manualRowOrder, view.recordIds]
  );
  const [shown, setShown] = useState(rowsPerPage);
  const step = rowsPerPage;
  const expanded =
    !!workspace.collections?.nodes?.utils?.hold &&
    !database.shared &&
    shown > rowsPerPage;
  const expand = () => setShown((count) => Math.max(count, shown + step));
  const first = useOrderedRecordsQuery(
    view.filters,
    view.sorts,
    order,
    shown,
    expand,
    !expanded
  );
  const query = useTablePages(first, order, shown, expand, expanded);
  const records = query.data;
  const reorder = async (
    recordIds: string[],
    anchorId: string,
    side: 'before' | 'after'
  ) => {
    // A new row can be on show before its place in the order is read.
    const read = new Set(records.map((record) => record.id));
    if (![...recordIds, anchorId].every((id) => read.has(id))) {
      toast.error('Read to the end of the table before moving this row.');
      return;
    }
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
      // The order is the same for everyone. Moving rows among the ones this
      // person filtered for themselves would rearrange rows they do not see.
      onReorder={
        database.canEdit && !database.isLocked && !view.personal?.isChanged
          ? reorder
          : undefined
      }
    />
  );
};

/** New rows that the rows on show leave out, in the order they were added. */
const useNewRowsLeftOut = (records: LocalRecordNode[]) => {
  const workspace = useWorkspace();
  const { newRowIds = [] } = useDatabaseView();
  const added = useLiveQuery(
    (q) =>
      newRowIds.length
        ? q
            .from({ nodes: workspace.collections.nodes })
            .where(({ nodes }) => inArray(nodes.id, [...newRowIds]))
        : undefined,
    [workspace.userId, newRowIds.join()]
  ).data as LocalRecordNode[] | undefined;
  if (!added?.length) return [];
  const shown = new Set(records.map((record) => record.id));
  return added
    .filter((record) => !shown.has(record.id))
    .sort((a, b) => newRowIds.indexOf(a.id) - newRowIds.indexOf(b.id));
};

const SelectableTableBody = ({
  query,
  savedOrder,
  lookedThrough,
  onReorder,
}: {
  query: ReturnType<typeof useRecordsQuery>;
  savedOrder?: number;
  lookedThrough?: number;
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
  const newRowsLeftOut = useNewRowsLeftOut(data);
  const records = newRowsLeftOut.length ? [...data, ...newRowsLeftOut] : data;
  const view = useDatabaseView();
  const rowsPerPage = useRowsPerPage();
  const { inline } = useDatabaseViews();
  // On a page there is text below the table. Hold the room its rows will take
  // so that text stays put when they arrive.
  const reservedRows =
    inline && records.length === 0
      ? Math.min(
          rowsPerPage,
          view.recordIds?.length ?? rowsPerPage,
          savedOrder || rowsPerPage
        )
      : 0;
  const { userId } = useWorkspace();
  const database = useDatabase();
  const rootKey =
    database.rootId && !database.shared
      ? userId + '.' + database.rootId
      : undefined;
  const [rootCaughtUp] = useMetadata<boolean>('sync.root', rootKey);
  const [initialComplete] = useMetadata<boolean>('sync.root.initial', rootKey);
  const syncing = !database.shared && rootCaughtUp === false;
  // Unknown legacy checkpoints keep their previous offline export behavior.
  const awaitingFirst =
    !database.shared && initialComplete === false && rootCaughtUp !== true;
  // Every change made in the space clears the first flag for a moment. Only the
  // first read says that rows this table never had are still on the way.
  const firstSync = syncing && initialComplete !== true;
  const visibleTable = useRecordsAhead(awaitingFirst, rowsPerPage);
  const table = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [request, setRequest] = useState<{
    action: 'edit' | 'delete';
    serial: number;
  } | null>(null);
  const anchor = useRef<string | null>(null);
  const [readingAll, setReadingAll] = useState(false);
  const [paused, setPaused] = useState(false);
  const [pass, setPass] = useState(0);
  // Whatever comes or goes above the rows moves all of them, and a click that
  // was on its way lands in the row next to the one it was meant for. So the
  // bar above is there from the start or not at all, and does not leave again.
  const [topBar, setTopBar] = useState({ shown: false, settled: false });
  const topSettled = topBar.settled || (isReady && !firstSync);
  const topShown =
    readingAll ||
    firstSync ||
    (hasNextPage && !topBar.settled) ||
    // Without rows there is nothing to hold in place.
    (topBar.shown && (records.length > 0 || hasNextPage));
  if (topShown !== topBar.shown || topSettled !== topBar.settled)
    setTopBar({ shown: topShown, settled: topSettled });
  const fetchRef = useRef(fetchNextPage);
  fetchRef.current = fetchNextPage;

  const startReadingAll = () => {
    setPass(0);
    setPaused(false);
    setReadingAll(true);
  };

  // Read an ordinary page at a time so a large saved order does not open
  // one huge query. Yield between pages so the browser can paint and the
  // reader can stop. A new run has its own safety budget.
  useEffect(() => {
    if (!readingAll) return;
    if (isError) {
      setReadingAll(false);
      return;
    }
    if (!isReady || isFetchingNextPage) return;
    // A short prefix while the root is still arriving is not the end.
    // Remain armed until more records arrive or synchronization completes.
    if (!hasNextPage && syncing) return;

    const timer = setTimeout(() => {
      if (!hasNextPage) {
        setReadingAll(false);
      } else if (pass >= READ_ALL_LIMIT) {
        setPaused(true);
        setReadingAll(false);
      } else {
        fetchRef.current();
        setPass((count) => count + 1);
      }
    }, 16);
    return () => clearTimeout(timer);
  }, [
    readingAll,
    pass,
    isReady,
    isError,
    hasNextPage,
    isFetchingNextPage,
    syncing,
  ]);
  const windowed = useTableWindow(records);
  const selectedRecords = records.filter((record) => selected.has(record.id));
  const allLoadedSelected =
    records.length > 0 && selectedRecords.length === records.length;
  const matching = useMatchingRows(
    allLoadedSelected && hasNextPage && !database.shared
  );
  // Rows that were selected without being read, after the ones on show.
  const [unread, setUnread] = useState<MatchingRecord[]>([]);
  const loadedIds = new Set(records.map((record) => record.id));
  const selectedRows = [
    ...selectedRecords,
    ...unread.filter(({ id }) => selected.has(id) && !loadedIds.has(id)),
  ];
  const selectedIds = selectedRows.map((record) => record.id);
  useRowClipboard(table, selectedRows);
  const selectMatching = async () => {
    try {
      const rows = await matching.read();
      setUnread(rows);
      setSelected(
        (current) => new Set([...current, ...rows.map(({ id }) => id)])
      );
    } catch {
      toast.error('Could not select all the rows. Please try again.');
    }
  };
  // Rows that are not on show can stop matching without anybody seeing it.
  const refreshSelection = async () => {
    if (selectedRows.length === selectedRecords.length) return selectedRows;
    const rows = await matching.read();
    const current = new Set(rows.map(({ id }) => id));
    for (const { id } of records) current.add(id);
    setUnread(rows);
    setSelected((ids) => new Set([...ids].filter((id) => current.has(id))));
    return selectedRows.filter(({ id }) => current.has(id));
  };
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
      {(readingAll || awaitingFirst) && (
        <span hidden data-export-file-loading />
      )}
      <TableBulkActions
        records={selectedRows}
        request={request}
        refresh={refreshSelection}
        selectAll={
          matching.rows?.some(({ id }) => !selected.has(id))
            ? {
                count: matching.rows.length,
                isNarrowed: view.filters.length > 0 || !!view.keyword,
                isPartial: firstSync,
                onSelect: () => void selectMatching(),
              }
            : undefined
        }
        clearSelection={(completed) =>
          setSelected((current) =>
            completed
              ? new Set([...current].filter((id) => !completed.has(id)))
              : new Set()
          )
        }
      />
      {!isError && topShown && (
        <TableReadingBar
          edge="top"
          loaded={data.length}
          savedOrder={savedOrder}
          lookedThrough={lookedThrough}
          hasNextPage={hasNextPage}
          syncing={firstSync}
          readingAll={readingAll}
          paused={paused}
          busy={!isReady || isFetchingNextPage}
          onLoadMore={fetchNextPage}
          onReadToEnd={startReadingAll}
          onStop={() => setReadingAll(false)}
        />
      )}
      <div
        ref={visibleTable}
        className="database-table-scroll mt-2 w-full min-w-full max-w-full overflow-auto pr-5 has-[[data-opens]:focus]:pb-44"
      >
        {/* The columns decide how wide the table is. Inside the frame the
            rows have to keep that width rather than be squeezed into it: a
            cell carries a width of its own, but as a flex item it gives that
            width up the moment the row is told to fit the page. */}
        <div ref={table} className="w-max min-w-full">
          <TableViewHeader
            showDragHandle={!!onReorder}
            selection={
              <Checkbox
                aria-label="Select loaded rows"
                checked={
                  allLoadedSelected
                    ? true
                    : selectedRows.length > 0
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
          <div ref={windowed.body} className="border-t">
            {isError ? (
              <p
                role="alert"
                data-export-database-error
                className="p-4 text-sm text-muted-foreground"
              >
                Could not load records.
              </p>
            ) : records.length > 0 ? (
              // The bars say it: a line here would push the rows down.
              (!isReady || isFetchingNextPage) && (
                <span hidden data-export-file-loading />
              )
            ) : !isReady || isFetchingNextPage || awaitingFirst ? (
              <p
                role="status"
                data-export-file-loading
                className="p-4 text-sm text-muted-foreground"
                style={
                  reservedRows
                    ? { minHeight: reservedRows * TABLE_ROW_HEIGHT }
                    : undefined
                }
              >
                Loading records…
              </p>
            ) : hasNextPage ? (
              <p role="status" className="p-4 text-sm text-muted-foreground">
                No matching records in this part. Load more to continue.
              </p>
            ) : (
              <TableViewEmptyPlaceholder />
            )}
            {windowed.rows.map(({ index, gap }) => {
              const record = records[index]!;
              return (
                <Fragment key={record.id}>
                  {gap > 0 && <div aria-hidden style={{ height: gap }} />}
                  <TableViewRow
                    measure={windowed.measure}
                    index={index}
                    record={record}
                    onReorder={onReorder}
                    selectedIds={
                      selected.has(record.id) ? selectedIds : undefined
                    }
                  />
                </Fragment>
              );
            })}
            {windowed.bottom > 0 && (
              <div aria-hidden style={{ height: windowed.bottom }} />
            )}
          </div>
          {newRowsLeftOut.length > 0 && (
            <p
              role="status"
              data-export-exclude
              className="sticky left-0 w-fit px-2 py-1 text-sm text-muted-foreground"
            >
              {newRowsLeftOut.length === 1
                ? 'The last row is new and is kept here for now.'
                : `The last ${newRowsLeftOut.length} rows are new and are kept here for now.`}{' '}
              A filter, the search, the sort or the number of rows read leaves
              such rows out.
            </p>
          )}
          <TableViewRecordCreateRow />
        </div>
      </div>
      {/* Reading further is always a choice made here. The table reads the
          page it was asked for and then holds still. */}
      {!isError &&
        (records.length > 0 ||
          (hasNextPage && !!savedOrder) ||
          readingAll ||
          firstSync) && (
          <TableReadingBar
            edge="bottom"
            loaded={data.length}
            savedOrder={savedOrder}
            lookedThrough={lookedThrough}
            hasNextPage={hasNextPage}
            syncing={syncing}
            readingAll={readingAll}
            paused={paused}
            busy={!isReady || isFetchingNextPage}
            onLoadMore={fetchNextPage}
            onReadToEnd={startReadingAll}
            onStop={() => setReadingAll(false)}
          />
        )}
    </TableSelectionContext.Provider>
  );
};
