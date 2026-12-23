import { useEffect, useRef, useState } from 'react';

import {
  databaseAheadIdLimit,
  databaseAheadRowLimit,
  type DatabaseAheadRows,
  type DatabaseViewFilterAttributes,
  type DatabaseViewSortAttributes,
} from '@colanode/core';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseInView } from '@colanode/ui/contexts/database-in-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useDatabaseSyncing } from '@colanode/ui/hooks/use-database-syncing';
import { fetchDatabaseAhead } from '@colanode/ui/lib/database-ahead';

interface RecordsAheadInput {
  filters: DatabaseViewFilterAttributes[];
  sorts: DatabaseViewSortAttributes[];
  ids?: { mode: 'include' | 'exclude'; values: readonly string[] };
  recordIds?: readonly string[];
  /** How many rows the reader has asked to see. */
  shown: number;
  enabled: boolean;
}

/** What has been asked for one query, page after page. */
type Run = {
  key: string;
  /** Rows of the query asked for so far, counted by the server's order. */
  offset: number;
  /** Rows asked for by name. */
  named: Set<string>;
  found: number;
  hasMore: boolean;
  busy: boolean;
  /** The space turned out to need no asking, or there was no answer. */
  stopped: boolean;
  left: boolean;
};

const newRun = (key: string): Run => ({
  key,
  offset: 0,
  named: new Set(),
  found: 0,
  hasMore: true,
  busy: false,
  stopped: false,
  left: false,
});

/**
 * Asks for the rows a query is about to show while their space is still being
 * read. The stream sends a space in the order it was written, and only the
 * server knows which of the rows still to come belong at the top.
 *
 * The rows land in the local database like any others, so the query itself
 * shows them. This only says what is known about the ones not here yet.
 */
export const useRecordsAhead = ({
  filters,
  sorts,
  ids,
  recordIds,
  shown,
  enabled,
}: RecordsAheadInput) => {
  const { userId } = useWorkspace();
  const database = useDatabase();
  const { inView } = useDatabaseInView();
  const syncing = useDatabaseSyncing();
  // The rows the query is held to, when it is held to some.
  const include =
    ids?.mode === 'include'
      ? recordIds
        ? ids.values.filter((id) => recordIds.includes(id))
        : ids.values
      : recordIds;
  const exclude = ids?.mode === 'exclude' ? ids.values : undefined;
  const askable =
    (include?.length ?? 0) <= databaseAheadIdLimit &&
    (exclude?.length ?? 0) <= databaseAheadIdLimit;
  const active = enabled && syncing && inView && askable;

  // A saved order names the rows of a page outright. Everything named fits on
  // the page, so there is no order or filter to leave to the server.
  const slots =
    ids?.mode === 'include' && ids.values.length < shown
      ? ids.values
      : undefined;
  const key = JSON.stringify([
    userId,
    database.id,
    slots ? 'slots' : [filters, sorts, ids?.mode, ids?.values, recordIds],
  ]);

  const current = useRef<Run>(newRun(key));
  const [, setAnswers] = useState(0);
  // A run belongs to its key: another one starts over from the first row.
  const run = current.current.key === key ? current.current : newRun(key);

  const next = (from: Run): DatabaseAheadRows | null => {
    if (from.stopped) return null;
    if (slots) {
      const names = slots
        .filter((id) => !from.named.has(id))
        .slice(0, databaseAheadRowLimit);
      return names.length > 0
        ? {
            filters: [],
            sorts: [],
            include: names,
            offset: 0,
            limit: names.length,
          }
        : null;
    }
    if (!from.hasMore || from.offset >= shown) return null;
    return {
      filters,
      sorts,
      ...(include && { include: [...include] }),
      ...(exclude?.length && { exclude: [...exclude] }),
      offset: from.offset,
      limit: Math.min(databaseAheadRowLimit, shown - from.offset),
      locale: navigator.language,
    };
  };
  const latest = useRef({ active, next });
  latest.current = { active, next };

  useEffect(() => {
    const mine = newRun(key);
    current.current = mine;
    setAnswers((count) => count + 1);
    return () => {
      mine.left = true;
    };
  }, [key]);

  const wanted = active ? JSON.stringify(next(run)) : 'null';
  useEffect(() => {
    const mine = current.current;
    if (wanted === 'null' || mine.key !== key || mine.busy || mine.left) return;
    const rows = JSON.parse(wanted) as DatabaseAheadRows;
    mine.busy = true;
    void fetchDatabaseAhead(
      {
        type: 'database.ahead.fetch',
        userId,
        databaseId: database.id,
        rootId: database.rootId,
        rows,
      },
      () => mine.left || !latest.current.active
    ).then((answer) => {
      mine.busy = false;
      if (answer.status !== 'ready') mine.stopped = true;
      else {
        mine.found += answer.rowCount;
        if (slots) rows.include?.forEach((id) => mine.named.add(id));
        else {
          mine.offset += rows.limit;
          mine.hasMore = answer.hasMore;
        }
      }
      if (!mine.left) setAnswers((count) => count + 1);
    });
  });

  const asking = active && next(run) !== null;
  // The server has been asked for every row the page can hold.
  const settled = active && !asking && !run.stopped;
  return {
    syncing,
    asking,
    /** There are rows past the ones asked for. */
    hasMore: settled && !slots && run.hasMore,
    /** There is nothing to show, as opposed to nothing here yet. */
    isKnownEmpty:
      settled && (run.found === 0 || (!!slots && filters.length > 0)),
  };
};
