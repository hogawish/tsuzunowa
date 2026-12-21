import { useMemo } from 'react';

import { orderRecordIds } from '@colanode/client/lib';
import type {
  DatabaseViewFilterAttributes,
  DatabaseViewSortAttributes,
} from '@colanode/core';
import { useRecordsQuery } from '@colanode/ui/hooks/use-records-query';

const NO_IDS: readonly string[] = [];

/**
 * Read a saved-order prefix by ID, independently of the property's sort order.
 * Only after that prefix is exhausted do unsaved records fill the remaining
 * page budget. A filtered or removed saved ID still consumes a prefix slot;
 * callers can keep paging through such slots to reach later matches.
 */
export const useOrderedRecordsQuery = (
  filters: DatabaseViewFilterAttributes[],
  sorts: DatabaseViewSortAttributes[],
  order: readonly string[],
  shown: number,
  fetchNextPage: () => void
): ReturnType<typeof useRecordsQuery> => {
  const visibleOrder = useMemo(() => order.slice(0, shown), [order, shown]);
  const moreOrdered = visibleOrder.length < order.length;
  const tailCapacity = Math.max(0, shown - order.length);

  const ranked = useRecordsQuery(filters, sorts, visibleOrder.length + 1, {
    mode: 'include',
    values: visibleOrder,
  });
  // Avoid reading the unsaved tail until the saved prefix is exhausted.
  // At an exact boundary, read a single candidate to detect another page.
  const unranked = useRecordsQuery(
    filters,
    sorts,
    Math.max(1, tailCapacity),
    moreOrdered
      ? { mode: 'include', values: NO_IDS }
      : { mode: 'exclude', values: order }
  );
  const byId = new Map(ranked.data.map((record) => [record.id, record]));
  const tail = unranked.data.slice(0, tailCapacity);
  const records = [
    ...orderRecordIds([...byId.keys()], visibleOrder).map(
      (id) => byId.get(id)!
    ),
    ...tail.filter((record) => !byId.has(record.id)),
  ];

  return {
    ...unranked,
    data: records,
    hasNextPage:
      moreOrdered || tail.length < unranked.data.length || unranked.hasNextPage,
    fetchNextPage,
    isLoading: ranked.isLoading || unranked.isLoading,
    isFetchingNextPage:
      ranked.isFetchingNextPage || unranked.isFetchingNextPage,
    isReady: ranked.isReady && unranked.isReady,
    isError: ranked.isError || unranked.isError,
  };
};
