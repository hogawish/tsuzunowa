import { useMemo, useState } from 'react';
import { toast } from 'sonner';

import { boardColumnOrderKey } from '@colanode/client/lib';
import {
  extractNodeRole,
  type DatabaseViewFilterAttributes,
} from '@colanode/core';
import { BoardViewRecordCard } from '@colanode/ui/components/databases/boards/board-view-record-card';
import { BoardViewRecordCreateCard } from '@colanode/ui/components/databases/boards/board-view-record-create-card';
import { RecordProvider } from '@colanode/ui/components/records/record-provider';
import { Button } from '@colanode/ui/components/ui/button';
import { useBoardView } from '@colanode/ui/contexts/board-view';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  orderWithin,
  useOrderedRecordsQuery,
} from '@colanode/ui/hooks/use-ordered-records-query';
import { useRecordsQuery } from '@colanode/ui/hooks/use-records-query';
import { useRowsPerPage } from '@colanode/ui/hooks/use-rows-per-page';
import { useViewRecordsQuery } from '@colanode/ui/hooks/use-view-records-query';

export const BoardViewColumnRecords = () => {
  const view = useDatabaseView();
  const boardView = useBoardView();
  const rowsPerPage = useRowsPerPage();
  const filters = useMemo(
    () => [...view.filters, boardView.filter],
    [view.filters, boardView.filter]
  );
  const key = JSON.stringify([
    view.id,
    view.keyword,
    boardView.field.id,
    boardView.columnValue,
    filters,
    view.sorts,
    view.recordIds,
    rowsPerPage,
  ]);
  return (
    <PagedBoardColumn key={key} filters={filters} rowsPerPage={rowsPerPage} />
  );
};

const PagedBoardColumn = ({
  filters,
  rowsPerPage,
}: {
  filters: DatabaseViewFilterAttributes[];
  rowsPerPage: number;
}) => {
  const view = useDatabaseView();
  const boardView = useBoardView();
  const [shown, setShown] = useState(rowsPerPage);
  const key = boardColumnOrderKey(boardView.field.id, boardView.columnValue);
  const saved = view.boardCardOrder?.[key];
  const order = useMemo(
    () => saved && orderWithin(saved, view.recordIds),
    [saved, view.recordIds]
  );
  // Keep the current page budget when a first drag creates a saved order.
  const loadMore = () =>
    setShown((count) => Math.max(count, shown + rowsPerPage));
  // A column nobody has arranged follows the order of the whole view.
  if (!order?.length && view.manualSort)
    return <ViewOrderBoardColumn filters={filters} />;
  return order?.length && !view.keyword ? (
    <OrderedBoardColumn
      filters={filters}
      shown={shown}
      loadMore={loadMore}
      order={order}
    />
  ) : (
    <SortedBoardColumn
      order={order}
      filters={filters}
      shown={shown}
      loadMore={loadMore}
    />
  );
};

type BoardPageProps = {
  filters: DatabaseViewFilterAttributes[];
  shown: number;
  loadMore: () => void;
};

const SortedBoardColumn = ({
  filters,
  shown,
  loadMore,
  order,
}: BoardPageProps & { order?: readonly string[] }) => {
  const view = useDatabaseView();
  const result = useRecordsQuery(filters, view.sorts, shown, undefined, order);
  return (
    <BoardColumnCards
      filters={filters}
      query={{ ...result, fetchNextPage: loadMore }}
    />
  );
};

const OrderedBoardColumn = ({
  filters,
  shown,
  loadMore,
  order,
}: BoardPageProps & { order: readonly string[] }) => {
  const view = useDatabaseView();
  const query = useOrderedRecordsQuery(
    filters,
    view.sorts,
    order,
    shown,
    loadMore
  );
  return <BoardColumnCards filters={filters} query={query} />;
};

const ViewOrderBoardColumn = ({ filters }: Pick<BoardPageProps, 'filters'>) => {
  const query = useViewRecordsQuery(filters);
  return <BoardColumnCards filters={filters} query={query} />;
};

const BoardColumnCards = ({
  filters,
  query,
}: {
  filters: DatabaseViewFilterAttributes[];
  query: ReturnType<typeof useRecordsQuery>;
}) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useDatabaseView();
  const boardView = useBoardView();
  const records = query.data;

  const reorder = async (
    recordId: string,
    anchorId: string,
    side: 'before' | 'after'
  ) => {
    try {
      const result = await window.colanode.executeMutation({
        type: 'board.card.reorder',
        userId: workspace.userId,
        databaseId: database.id,
        viewId: view.id,
        fieldId: boardView.field.id,
        column: boardView.columnValue,
        visibleIds: records.map((record) => record.id),
        recordId,
        anchorId,
        side,
      });
      if (!result.success) throw new Error(result.error.message);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : 'Could not save the card order.'
      );
    }
  };

  return (
    <div className="mt-3 flex flex-col gap-2">
      {records.map((record) => {
        const role =
          extractNodeRole(record, workspace.userId, workspace.groupRoles) ??
          database.role;

        return (
          <RecordProvider key={record.id} record={record} role={role}>
            <BoardViewRecordCard
              onReorder={
                !view.keyword &&
                // The card order is the same for everyone, so it is not taken
                // from what this person filtered or sorted for themselves.
                !view.personal?.isChanged &&
                database.canEdit &&
                !database.isLocked &&
                query.isReady &&
                !query.isError &&
                !query.isFetchingNextPage
                  ? reorder
                  : undefined
              }
            />
          </RecordProvider>
        );
      })}
      {query.isError ? (
        <p
          role="alert"
          data-export-database-error
          className="px-2 text-sm text-muted-foreground"
        >
          Could not load cards.
        </p>
      ) : !query.isReady ? (
        <p
          role="status"
          data-export-file-loading
          className="px-2 text-sm text-muted-foreground"
        >
          Loading cards…
        </p>
      ) : null}
      {query.hasNextPage && !query.isError && (
        <Button
          type="button"
          variant="outline"
          disabled={!query.isReady || query.isFetchingNextPage}
          onClick={() => query.fetchNextPage()}
        >
          Load more cards
        </Button>
      )}
      <BoardViewRecordCreateCard filters={filters} />
    </div>
  );
};
