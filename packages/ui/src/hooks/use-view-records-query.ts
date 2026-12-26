import { useEffect, useMemo, useRef, useState } from 'react';

import type { DatabaseViewFilterAttributes } from '@colanode/core';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import {
  orderWithin,
  useOrderedRecordsQuery,
} from '@colanode/ui/hooks/use-ordered-records-query';
import { useRecordsQuery } from '@colanode/ui/hooks/use-records-query';
import { useRowsPerPage } from '@colanode/ui/hooks/use-rows-per-page';

const NO_ORDER: readonly string[] = [];

/**
 * The rows of a view in the order it shows them, whatever its layout: the
 * saved order if it has one in use, and its sorts otherwise.
 *
 * A saved ID the filters leave out still takes a slot of the saved order. The
 * layouts that read here have no way to say so, so this reads on until a page
 * is full.
 */
export const useViewRecordsQuery = (
  filters: DatabaseViewFilterAttributes[],
  enabled: boolean = true
): ReturnType<typeof useRecordsQuery> => {
  const view = useDatabaseView();
  const rowsPerPage = useRowsPerPage();
  const saved = view.manualSort ? view.manualRowOrder : undefined;
  // A search ranks the rows by itself, and only breaks ties by this order.
  const order = useMemo(
    () =>
      saved && !view.keyword ? orderWithin(saved, view.recordIds) : NO_ORDER,
    [saved, view.keyword, view.recordIds]
  );
  const ordered = order.length > 0;

  const key = JSON.stringify([
    view.id,
    view.keyword,
    filters,
    view.sorts,
    view.recordIds,
    rowsPerPage,
  ]);
  const first = { key, slots: rowsPerPage, wanted: rowsPerPage };
  const [saw, setPage] = useState(first);
  const page = saw.key === key ? saw : first;

  const plain = useRecordsQuery(
    filters,
    view.sorts,
    undefined,
    undefined,
    saved,
    enabled && !ordered
  );
  const inOrder = useOrderedRecordsQuery(
    filters,
    view.sorts,
    order,
    page.slots,
    () => {
      if (settled)
        setPage({
          key,
          slots: page.slots + rowsPerPage,
          wanted: inOrder.data.length + rowsPerPage,
        });
    },
    enabled && ordered
  );

  const readOn =
    enabled &&
    ordered &&
    inOrder.isReady &&
    !inOrder.isError &&
    inOrder.hasNextPage &&
    inOrder.data.length < page.wanted;
  useEffect(() => {
    if (!readOn) return;
    setPage({
      ...page,
      slots:
        page.slots < order.length
          ? Math.min(page.slots * 2, order.length + rowsPerPage)
          : page.slots + rowsPerPage,
    });
  }, [readOn, page.slots]);

  const settled = inOrder.isReady && !readOn;
  const last = useRef<{ key: string; data: typeof inOrder.data } | null>(null);
  if (ordered && settled) last.current = { key, data: inOrder.data };

  if (!ordered) return plain;
  // The rows already on screen stay there while more of the order is read.
  const kept = !settled && last.current?.key === key ? last.current : null;
  return {
    ...inOrder,
    ...(kept && { data: kept.data }),
    isReady: settled || !!kept,
    isFetchingNextPage: inOrder.isFetchingNextPage || !settled,
  } as ReturnType<typeof useRecordsQuery>;
};
